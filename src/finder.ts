// File search launcher (⌘⇧P / Ctrl+Shift+P): Spotlight-style UI over the Everything-style index.
import { api, errMsg, type Entry, type IndexStatus } from "./api";
import { holdModal, toast } from "./dialogs";
import { fmtDate, fmtInt, fmtSize, h, highlight, isMac, terms } from "./format";
import { ICONS, fileIcon, kindOf } from "./icons";
import { baseName, parentOf } from "./paths";
import { saveSoon, settings } from "./settings";

export interface FinderHost {
  /** Folder of the active pane ("현재 폴더 아래" scope). */
  currentDir(): string;
  home: string;
  status(): IndexStatus | null;
  /** Show `dir` in the active pane, selecting `select`. */
  reveal(dir: string, select?: string): void;
}

const LIMIT = 200;
const RECENT_CAP = 30;

let open = false;
let onStatus: ((s: IndexStatus | null) => void) | null = null;

/** Index status changed (forwarded by main while the launcher is open). */
export function finderStatus(s: IndexStatus | null) {
  onStatus?.(s);
}

function remember(e: Entry) {
  const r = settings.recentFiles.filter((x) => x.path !== e.path);
  r.unshift({ path: e.path, name: e.name, isDir: e.isDir });
  settings.recentFiles = r.slice(0, RECENT_CAP);
  saveSoon();
}

export function openFinder(host: FinderHost, initial = "") {
  if (open) return;
  open = true;
  const release = holdModal();
  const prevFocus = document.activeElement as HTMLElement | null;
  const M = isMac() ? "⌘" : "Ctrl+";
  const A = isMac() ? "⌥" : "Alt+";

  const input = h("input", { class: "bm-input", type: "text", spellcheck: "false", autocomplete: "off", placeholder: "파일·폴더 이름 — *.pdf  ext:docx  folder:  !temp  size:>10mb  src/main" });
  input.value = initial;
  const chips = h("div", { class: "bm-chips" });
  const list = h("div", { class: "bm-list", role: "listbox" });
  const foot = h("div", { class: "bm-foot" });
  const box = h("div", { class: "bm-box finder", role: "dialog", "aria-label": "파일 검색" }, h("div", { class: "bm-search" }, h("span", { class: "bm-search-ic", html: ICONS.search }), input), chips, list, foot);
  const back = h("div", { class: "bm-back" }, box);
  document.body.append(back);
  input.focus();
  input.select();

  let scope: "all" | "here" = settings.searchScope;
  let kind: "" | "file" | "folder" = "";
  let results: Entry[] = [];
  let total = 0;
  let ms = 0;
  let sel = 0;
  let seq = 0;
  let timer = 0;
  const here = host.currentDir();
  const tilde = (p: string) => (host.home && p.startsWith(host.home) ? "~" + p.slice(host.home.length) : p);

  const close = () => {
    if (!open) return;
    open = false;
    onStatus = null;
    clearTimeout(timer);
    document.removeEventListener("keydown", onKey, true);
    back.remove();
    release();
    prevFocus?.focus?.();
  };

  const act = async (e: Entry, how: "open" | "pane" | "finder" | "copy") => {
    try {
      if (how === "copy") {
        await api.clipboardWrite(e.path);
        toast("경로를 복사했습니다.", "ok", 1200);
        return;
      }
      remember(e);
      close();
      if (how === "finder") await api.reveal(e.path);
      else if (how === "pane" || e.isDir) {
        if (e.isDir && how === "open") host.reveal(e.path);
        else host.reveal(parentOf(e.path) ?? e.path, e.path);
      } else await api.openPath(e.path);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  };

  const renderChips = () => {
    chips.replaceChildren();
    const chip = (label: string, on: boolean, f: () => void, title = "") => {
      const b = h("button", { class: "chip sm" + (on ? " on" : ""), title }, label);
      b.addEventListener("click", () => {
        f();
        run();
        input.focus();
      });
      chips.append(b);
    };
    chip("전체", scope === "all", () => (scope = "all"));
    chip(`현재 폴더 아래: ${baseName(here) || here}`, scope === "here", () => (scope = "here"), here);
    chips.append(h("span", { class: "bm-chip-sep" }));
    chip("모두", kind === "", () => (kind = ""));
    chip("파일", kind === "file", () => (kind = "file"));
    chip("폴더", kind === "folder", () => (kind = "folder"));
  };

  const row = (e: Entry, i: number, ts: string[]) => {
    const name = h("span", { class: "bm-title" });
    highlight(name, e.name, ts);
    const parent = parentOf(e.path) ?? "";
    const el = h(
      "div",
      { class: "bm-row" + (i === sel ? " sel" : ""), role: "option", title: e.path },
      h("span", { class: "fd-ic f-ic" + (e.isDir ? " folder" : " kd-" + kindOf(e.ext)), html: e.isDir ? ICONS.folder : fileIcon(e.ext) }),
      h("div", { class: "bm-text" }, name, h("div", { class: "bm-sub" }, h("span", { class: "fd-path" }, tilde(parent)))),
      h("span", { class: "fd-meta" }, e.isDir ? "폴더" : fmtSize(e.size), h("small", {}, fmtDate(e.modified).slice(0, 10))),
    );
    el.addEventListener("mousemove", () => {
      if (sel !== i) {
        sel = i;
        mark();
      }
    });
    el.addEventListener("click", (ev) => act(e, (isMac() ? ev.metaKey : ev.ctrlKey) ? "pane" : ev.shiftKey ? "finder" : ev.altKey ? "copy" : "open"));
    return el;
  };

  const render = (note?: string) => {
    list.replaceChildren();
    const q = input.value.trim();
    const ts = terms(q).filter((t) => !t.includes(":") && !t.startsWith("!") && !/[*?/\\]/.test(t));
    if (note) list.append(h("div", { class: "bm-empty" }, note));
    else if (!q) {
      if (settings.recentFiles.length) {
        list.append(h("div", { class: "fd-section" }, "최근 연 항목"));
        results = settings.recentFiles.map((r) => ({ name: r.name, path: r.path, isDir: r.isDir, isSymlink: false, isHidden: false, size: 0, modified: null, ext: r.isDir ? "" : (r.name.split(".").pop() ?? "").toLowerCase(), readonly: false }));
        results.forEach((e, i) => list.append(row(e, i, [])));
      } else list.append(h("div", { class: "bm-empty" }, "찾을 이름을 입력하세요"));
    } else {
      if (!results.length) list.append(h("div", { class: "bm-empty" }, "일치하는 항목이 없습니다"));
      results.forEach((e, i) => list.append(row(e, i, ts)));
      if (total > results.length) list.append(h("div", { class: "bm-more" }, `… ${fmtInt(total - results.length)}개 더 — 검색어를 더 입력하세요`));
    }
    const st = host.status();
    foot.replaceChildren(
      h("span", {}, q && !note ? `${fmtInt(total)}개 · ${ms < 1 ? "<1" : Math.round(ms)}ms` : st?.state === "ready" ? `색인 ${fmtInt(st.count)}개` : ""),
      h("span", { class: "bm-keys" }, h("kbd", {}, "⏎"), " 열기  ", h("kbd", {}, `${M}⏎`), " 패널에서 보기  ", h("kbd", {}, "⇧⏎"), isMac() ? " Finder  " : " 탐색기  ", h("kbd", {}, `${A}⏎`), " 경로 복사"),
    );
  };

  const mark = () => {
    list.querySelectorAll<HTMLElement>(".bm-row").forEach((r, i) => r.classList.toggle("sel", i === sel));
    list.querySelectorAll<HTMLElement>(".bm-row")[sel]?.scrollIntoView({ block: "nearest" });
  };

  const run = async () => {
    renderChips();
    const q = input.value.trim();
    const st = host.status();
    if (!settings.useIndex) return render("빠른 검색 색인이 꺼져 있습니다 — 설정에서 켜세요.");
    if (st?.state !== "ready") return render(st?.state === "building" ? `색인 만드는 중… ${fmtInt(st.scanned)}개 (처음 한 번만, 끝나면 바로 검색됩니다)` : "색인 불러오는 중…");
    sel = 0;
    if (!q) {
      results = [];
      total = 0;
      return render();
    }
    const my = ++seq;
    const full = kind ? `${kind}: ${q}` : q;
    try {
      const r = await api.indexSearch(full, scope === "here" ? here : null, settings.showHidden, LIMIT);
      if (my !== seq || !open) return;
      results = r.entries;
      total = r.total;
      ms = r.elapsedMs;
      render();
      list.scrollTop = 0;
    } catch (err) {
      render(errMsg(err));
    }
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
        if (input.value) {
          input.value = "";
          run();
        } else close();
        break;
      case "ArrowDown":
        move(1);
        break;
      case "ArrowUp":
        move(-1);
        break;
      case "PageDown":
        move(10);
        break;
      case "PageUp":
        move(-10);
        break;
      case "Enter":
        if (results[sel]) act(results[sel], mod ? "pane" : e.shiftKey ? "finder" : e.altKey ? "copy" : "open");
        break;
      case "Tab":
        scope = scope === "all" ? "here" : "all";
        run();
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
    e.stopPropagation(); // typing stays in the launcher
  };
  document.addEventListener("keydown", onKey, true);
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(run, 40);
  });
  back.addEventListener("mousedown", (e) => {
    if (e.target === back) close();
  });
  onStatus = () => run();
  run();
}
