// Bookmark launcher (⌘⇧O / Ctrl+Shift+O): Spotlight-style search over Chrome bookmarks.
// Title / URL / folder search, Hangul initial-consonant search (ㄱㅎ → 깃허브), frequently used first.
import { invoke } from "@tauri-apps/api/core";
import { api, errMsg } from "./api";
import { holdModal, toast } from "./dialogs";
import { chosung, fold, h, isChosung, isMac } from "./format";
import { ICONS } from "./icons";
import { saveSoon, settings } from "./settings";

interface Bookmark {
  title: string;
  url: string;
  folder: string;
  profile: number;
  icon: number | null;
  added: number;
}
interface Profile {
  browser: string;
  name: string;
  dir: string;
  count: number;
}
interface Data {
  profiles: Profile[];
  bookmarks: Bookmark[];
  icons: string[];
}

/** Searchable form of a bookmark, computed once per load. */
interface Item {
  b: Bookmark;
  title: string; // NFC
  tFold: string;
  tCho: string;
  host: string;
  uFold: string; // URL without scheme
  fFold: string;
}

const MAX_ROWS = 120;
const USAGE_CAP = 400;

const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, "").split(/[/?#]/)[0].replace(/^www\./, "");

function prepare(b: Bookmark): Item {
  const title = b.title.normalize("NFC");
  return { b, title, tFold: title.toLowerCase(), tCho: chosung(title), host: hostOf(b.url).toLowerCase(), uFold: fold(b.url.replace(/^[a-z]+:\/\//i, "")), fFold: fold(b.folder) };
}

/** Score one term; 0 = no match. */
function termScore(it: Item, t: string): number {
  if (isChosung(t)) return it.tCho.startsWith(t) ? 30 : it.tCho.includes(t) ? 20 : 0;
  if (it.tFold.startsWith(t)) return 40;
  if (it.tFold.includes(t)) return 30;
  if (it.host.startsWith(t)) return 26;
  if (it.tCho.includes(t)) return 18; // mixed text like "ㄱ허"
  if (it.uFold.includes(t)) return 14;
  if (it.fFold.includes(t)) return 8;
  return 0;
}

/** Usage boost: how often and how recently it was opened from here. */
function usageBoost(url: string): number {
  const u = settings.bookmarkUsage[url];
  if (!u) return 0;
  const days = (Date.now() - u[1]) / 86_400_000;
  return Math.log2(u[0] + 1) * 8 + Math.max(0, 12 - days);
}

function recordUse(url: string) {
  const m = settings.bookmarkUsage;
  const cur = m[url] ?? [0, 0];
  m[url] = [cur[0] + 1, Date.now()];
  const keys = Object.keys(m);
  if (keys.length > USAGE_CAP) {
    keys.sort((a, b) => m[a][1] - m[b][1]);
    for (const k of keys.slice(0, keys.length - USAGE_CAP)) delete m[k];
  }
  saveSoon();
}

/** Mark matched characters of the title (substring or initial-consonant hits). */
function titleMarks(it: Item, ts: string[]): boolean[] {
  const hit = new Array<boolean>(it.title.length).fill(false);
  for (const t of ts) {
    const hay = isChosung(t) ? it.tCho : it.tFold;
    if (hay.length !== it.title.length) continue; // lower-casing changed the length: skip marks
    let i = hay.indexOf(t);
    while (i >= 0) {
      for (let k = i; k < i + t.length; k++) hit[k] = true;
      i = hay.indexOf(t, i + t.length);
    }
  }
  return hit;
}

function marked(text: string, hit: boolean[]): HTMLElement {
  const el = h("span", { class: "bm-title" });
  let i = 0;
  while (i < text.length) {
    const on = hit[i];
    let j = i;
    while (j < text.length && hit[j] === on) j++;
    el.append(on ? h("mark", {}, text.slice(i, j)) : text.slice(i, j));
    i = j;
  }
  return el;
}

/** Stable pastel badge for sites without a cached favicon. */
function badge(host: string): HTMLElement {
  let x = 0;
  for (const c of host) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  const letter = (host.split(".").find((p) => p && p !== "m" && p !== "mobile") ?? host)[0]?.toUpperCase() ?? "?";
  return h("span", { class: "bm-badge", style: `--hue:${x % 360}` }, letter);
}

let data: Data | null = null;
let items: Item[] = [];
let open = false;

export async function openBookmarks() {
  if (open) return;
  open = true;
  const release = holdModal();
  const prevFocus = document.activeElement as HTMLElement | null;

  const input = h("input", { class: "bm-input", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "북마크 검색 — 제목 · 주소 · 폴더 · 초성(ㄱㅎ)" });
  const chips = h("div", { class: "bm-chips" });
  const list = h("div", { class: "bm-list", role: "listbox" });
  const foot = h("div", { class: "bm-foot" });
  const box = h("div", { class: "bm-box", role: "dialog", "aria-label": "북마크" }, h("div", { class: "bm-search" }, h("span", { class: "bm-search-ic", html: ICONS.starFill }), input), chips, list, foot);
  const back = h("div", { class: "bm-back" }, box);
  document.body.append(back);
  input.focus();

  let profile = -1; // -1 = all
  let folder = "";
  let results: Item[] = [];
  let total = 0;
  let sel = 0;

  const close = () => {
    if (!open) return;
    open = false;
    document.removeEventListener("keydown", onKey, true);
    back.remove();
    release();
    prevFocus?.focus?.();
  };

  const openItem = async (it: Item, how: "default" | "source" | "copy") => {
    const url = it.b.url;
    try {
      if (how === "copy") {
        await api.clipboardWrite(url);
        toast("주소를 복사했습니다.", "ok", 1200);
        return;
      }
      if (how === "source" || !/^(https?:|mailto:)/i.test(url)) {
        // chrome://, file:, bookmarklets… only the browser itself can open them.
        const browser = data?.profiles[it.b.profile]?.browser ?? "Chrome";
        if (!/^https?:/i.test(url)) {
          await api.clipboardWrite(url);
          toast(`${browser} 전용 주소라 복사했습니다 — 브라우저 주소창에 붙여넣으세요.`, "info", 3000);
          return;
        }
        await invoke("bookmark_open_in", { browser, url });
      } else await api.openUrl(url);
      recordUse(url);
      close();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const renderChips = () => {
    chips.replaceChildren();
    if (!data) return;
    const chip = (label: string, on: boolean, f: () => void, cls = "") => {
      const b = h("button", { class: "chip sm" + (on ? " on" : "") + cls }, label);
      b.addEventListener("click", () => {
        f();
        search();
        input.focus();
      });
      chips.append(b);
    };
    if (data.profiles.length > 1) {
      chip(`전체 ${data.bookmarks.length.toLocaleString("ko-KR")}`, profile < 0, () => (profile = -1));
      data.profiles.forEach((p, i) => chip(`${p.browser} · ${p.name} ${p.count.toLocaleString("ko-KR")}`, profile === i, () => (profile = i)));
    }
    if (folder) chip(`📁 ${folder}  ✕`, true, () => (folder = ""), " folder");
    chips.hidden = !chips.childElementCount;
  };

  const renderList = () => {
    list.replaceChildren();
    const ts = fold(input.value).split(/\s+/).filter(Boolean);
    if (!data) {
      list.append(h("div", { class: "bm-empty" }, "북마크를 읽는 중…"));
      return;
    }
    if (!data.profiles.length) {
      list.append(h("div", { class: "bm-empty" }, "Chrome 북마크를 찾지 못했습니다."));
      return;
    }
    if (!results.length) list.append(h("div", { class: "bm-empty" }, ts.length ? "일치하는 북마크가 없습니다" : "북마크가 없습니다"));
    results.forEach((it, i) => {
      const icon = it.b.icon !== null ? h("img", { class: "bm-icon", src: data!.icons[it.b.icon], alt: "", draggable: "false" }) : badge(it.host);
      const folderEl = h("button", { class: "bm-folder", title: "이 폴더로 좁히기" }, it.b.folder || "북마크");
      folderEl.addEventListener("click", (e) => {
        e.stopPropagation();
        folder = it.b.folder;
        search();
        input.focus();
      });
      const row = h(
        "div",
        { class: "bm-row" + (i === sel ? " sel" : ""), role: "option", title: it.b.url },
        icon,
        h("div", { class: "bm-text" }, marked(it.title, titleMarks(it, ts)), h("div", { class: "bm-sub" }, h("span", { class: "bm-host" }, it.host), folderEl)),
        h("span", { class: "bm-hint" }, "⏎"),
      );
      row.addEventListener("mousemove", () => {
        if (sel !== i) {
          sel = i;
          mark();
        }
      });
      row.addEventListener("click", (e) => openItem(it, (isMac() ? e.metaKey : e.ctrlKey) ? "copy" : e.shiftKey ? "source" : "default"));
      list.append(row);
    });
    if (total > results.length) list.append(h("div", { class: "bm-more" }, `… ${(total - results.length).toLocaleString("ko-KR")}개 더 — 검색어를 더 입력하세요`));
    const M = isMac() ? "⌘" : "Ctrl+";
    foot.replaceChildren(
      h("span", {}, data ? `${total.toLocaleString("ko-KR")}개` : ""),
      h("span", { class: "bm-keys" }, h("kbd", {}, "⏎"), " 열기  ", h("kbd", {}, "⇧⏎"), " Chrome에서  ", h("kbd", {}, `${M}⏎`), " 주소 복사  ", h("kbd", {}, "Esc"), " 닫기"),
    );
  };

  const mark = () => {
    list.querySelectorAll<HTMLElement>(".bm-row").forEach((r, i) => r.classList.toggle("sel", i === sel));
    list.querySelectorAll<HTMLElement>(".bm-row")[sel]?.scrollIntoView({ block: "nearest" });
  };

  const search = () => {
    const ts = fold(input.value).split(/\s+/).filter(Boolean);
    const scored: [number, Item][] = [];
    for (const it of items) {
      if (profile >= 0 && it.b.profile !== profile) continue;
      if (folder && !(it.b.folder === folder || it.b.folder.startsWith(folder + " › "))) continue;
      let s = 0;
      let ok = true;
      for (const t of ts) {
        const v = termScore(it, t);
        if (!v) {
          ok = false;
          break;
        }
        s += v;
      }
      if (!ok) continue;
      // No query: frequently/recently used first, then newest bookmarks.
      s += usageBoost(it.b.url) + (ts.length ? 0 : it.b.added / 1e13);
      scored.push([s, it]);
    }
    scored.sort((a, b) => b[0] - a[0] || a[1].title.length - b[1].title.length);
    total = scored.length;
    results = scored.slice(0, MAX_ROWS).map((x) => x[1]);
    sel = 0;
    renderChips();
    renderList();
    list.scrollTop = 0;
  };

  const onKey = (e: KeyboardEvent) => {
    if (!open || e.isComposing) return;
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    const move = (d: number) => {
      if (!results.length) return;
      sel = Math.max(0, Math.min(results.length - 1, sel + d));
      mark();
    };
    let handled = true;
    switch (e.key) {
      case "Escape":
        if (input.value || folder) {
          input.value = "";
          folder = "";
          search();
        } else close();
        break;
      case "ArrowDown":
        move(1);
        break;
      case "ArrowUp":
        move(-1);
        break;
      case "PageDown":
        move(8);
        break;
      case "PageUp":
        move(-8);
        break;
      case "Enter":
        if (results[sel]) openItem(results[sel], mod ? "copy" : e.shiftKey ? "source" : "default");
        break;
      case "Tab":
        if (data && data.profiles.length > 1) {
          profile = ((profile + 2 + (e.shiftKey ? -1 : 1)) % (data.profiles.length + 1)) - 1;
          search();
        }
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    } else e.stopPropagation(); // typing stays in the launcher
  };
  document.addEventListener("keydown", onKey, true);
  input.addEventListener("input", search);
  back.addEventListener("mousedown", (e) => {
    if (e.target === back) close();
  });

  renderList();
  try {
    const d = await invoke<Data>("bookmarks_load");
    if (d !== data) {
      data = d;
      items = d.bookmarks.map(prepare);
    }
  } catch (e) {
    toast(errMsg(e), "error");
  }
  if (open) search();
}
