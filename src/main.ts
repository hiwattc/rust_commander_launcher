import { invoke } from "@tauri-apps/api/core";
import "./fonts";
import "./styles/app.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, errMsg, events, type Entry, type IndexStatus } from "./api";
import { closeMenu, isModalOpen, menu, modal, toast, type MenuItem } from "./dialogs";
import { fmtSize, h, isMac, isWin } from "./format";
import { FONTS, fontFamily, isInstalled, primaryName } from "./fonts";
import { ICONS } from "./icons";
import { Ops } from "./ops";
import { Pane, type PaneHost } from "./pane";
import { QuickView } from "./quickview";
import { TermPanel } from "./termpanel";
import { Editor } from "./editor";
import { SizeView } from "./sizeview";
import { CompareView } from "./compare";
import { DecompView, isDecompilable } from "./decompile";
import { openSystemTools } from "./systools";
import { openBookmarks } from "./bookmarks";
import { finderStatus, openFinder } from "./finder";
import { baseName, parentOf, setPlatform } from "./paths";
import { FONT_MAX, FONT_MIN, loadSettings, onBeforeSave, saveNow, saveSoon, settings, type Density } from "./settings";
import { Sidebar } from "./sidebar";
import { installDragEmulation } from "./dragemu";
import { THEMES, applyTheme, themeById } from "./themes";

const MOD = isMac() ? "⌘" : "Ctrl+";
const TERM_KEY = MOD + "`";
const ops = new Ops();
let panes: Pane[] = [];
let sidebar: Sidebar;
let activeIdx: 0 | 1 = 0;
const qv = new QuickView(() => toggleQuickView(false));
const sv = new SizeView({
  onClose: () => toggleSizeView(false),
  navigate: (dir, select) => active().navigate(dir, { select: select ?? null }),
  sizes: (dir, children) => {
    // Show the analysed folder sizes in the panes' size column.
    for (const p of panes)
      for (const t of p.tabs)
        if (t.kind === "dir" && t.path === dir) {
          for (const c of children) t.sizes.set(c.path, c.size);
          p.rebuild(t);
          if (t === p.tab) p.render();
        }
  },
});
const cv = new CompareView({
  onClose: () => closeCompare(),
  onMax: () => layoutPanes(),
  reveal: (path, isDir) => {
    const p = active();
    if (isDir) p.navigate(path);
    else p.navigate(parentOf(path) ?? path, { select: path });
    p.focus();
  },
  copy: (sources, dest) => ops.transfer("copy", sources, dest),
  edit: (path) => editFile(path),
});
const dv = new DecompView({
  onClose: () => closeDecomp(),
  onMax: () => layoutPanes(),
  reveal: (dir, select) => {
    const p = active();
    p.navigate(dir, { select: select ?? null });
    p.focus();
  },
  edit: (path) => editFile(path),
});
const ed = new Editor({
  onHide: () => hideEditor(),
  onMax: () => layoutPanes(),
  saved: (path) => changed(parentOf(path) ?? path),
});

function hideEditor() {
  if (!ed.on) return;
  ed.on = false;
  ed.max = false;
  ed.el.remove();
  layoutPanes();
  panes.forEach((p) => p.render());
  active().focus();
}

/** Another overlay wants the editor's slot: ask about unsaved changes, close it, then run `then`.
 * Returns true when it took over (the caller should stop). */
function afterEditor(then: () => void): boolean {
  if (!ed.on) return false;
  ed.confirmLeave().then((ok) => {
    if (!ok) return;
    ed.close(true).then(then);
  });
  return true;
}

/** Open `path` in the built-in vi editor (F4 / right-click), in place of the other pane. */
async function editFile(path: string) {
  if (qv.on) toggleQuickView(false);
  if (tp.on) toggleTerminal(false);
  if (sv.on) toggleSizeView(false);
  if (cv.on) closeCompare();
  if (dv.on) closeDecomp();
  const fresh = !ed.on;
  if (fresh) {
    ed.on = true;
    if (settings.layout === 1) activeIdx = 0;
    panes[activeIdx ? 0 : 1].el.append(ed.el);
    layoutPanes();
    panes.forEach((p) => p.render());
  }
  if (!(await ed.open(path)) && fresh) hideEditor();
}

const tp = new TermPanel(() => toggleTerminal(false), () => terminalDir(), () => layoutPanes());

const active = () => panes[activeIdx];
const other = () => (settings.layout === 2 ? panes[activeIdx ? 0 : 1] : null);

// ------------------------------------------------------------------ appearance
const DENSITY: Record<Density, number> = { compact: 1.6, normal: 1.9, relaxed: 2.3 };

function applyAppearance() {
  applyTheme(settings.theme);
  const root = document.documentElement;
  root.style.setProperty("--font", fontFamily(settings.font));
  root.style.setProperty("--fs", settings.fontSize + "px");
  const rowH = Math.round(settings.fontSize * DENSITY[settings.density]);
  root.style.setProperty("--row-h", rowH + "px");
  for (const p of panes) {
    p.rowH = rowH;
    p.render();
    p.ensureVisible();
  }
  tp.restyle();
  renderStatusbar();
}

function setFontSize(n: number) {
  const v = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(n)));
  if (v === settings.fontSize) return;
  settings.fontSize = v;
  applyAppearance();
  saveSoon();
}

function setLayout(l: 1 | 2) {
  settings.layout = l;
  if (l === 1) activeIdx = 0;
  document.body.classList.toggle("one-col", l === 1);
  layoutPanes();
  panes.forEach((p) => p.render());
  renderToolbar();
  saveSoon();
  active().focus();
}

function layoutPanes() {
  const wrap = document.querySelector<HTMLElement>(".panes")!;
  const two = settings.layout === 2 || qv.on || tp.on || sv.on || ed.on || cv.on || dv.on;
  // Wide terminal: the pane holding it gets the whole area, the file pane collapses to 0.
  const big = tp.on && tp.max ? tp.el : ed.on && ed.max ? ed.el : cv.on && cv.max ? cv.el : dv.on && dv.max ? dv.el : null;
  const termIdx = big ? panes.findIndex((p) => p.el.contains(big)) : -1;
  wrap.style.gridTemplateColumns =
    termIdx === 1 ? "0px 0px 1fr" : termIdx === 0 ? "1fr 0px 0px" : two ? `${settings.splitRatio}fr 5px ${1 - settings.splitRatio}fr` : "1fr";
  document.body.classList.toggle("term-max", termIdx >= 0);
  document.body.classList.toggle("qv-on", qv.on || tp.on || sv.on || ed.on || cv.on || dv.on);
  const sb = document.querySelector<HTMLElement>(".main")!;
  // Hidden sidebar + splitter are display:none, so the panes are the only grid item.
  sb.style.gridTemplateColumns = settings.sidebarVisible ? `${settings.sidebarWidth}px 5px 1fr` : "1fr";
  document.body.classList.toggle("no-sidebar", !settings.sidebarVisible);
}

// ------------------------------------------------------------------ host glue
function activate(p: Pane) {
  if (panes[activeIdx] === p) return;
  if ((qv.on && p.el.contains(qv.el)) || (tp.on && p.el.contains(tp.el)) || (sv.on && p.el.contains(sv.el)) || (ed.on && p.el.contains(ed.el)) || (cv.on && p.el.contains(cv.el)) || (dv.on && p.el.contains(dv.el))) return;
  activeIdx = p.index;
  panes.forEach((x) => x.render());
  pathChanged(p);
}

function pathChanged(p: Pane) {
  if (p !== active()) return;
  sidebar.follow(p.path);
  getCurrentWindow().setTitle(`${baseName(p.path) || p.path} — filetree`).catch(() => {});
  renderToolbar();
  saveSoon();
}

function navigate(path: string, where: "active" | "tab" | "other" = "active") {
  if (where === "other" && settings.layout === 2) {
    const o = other()!;
    o.navigate(path);
    return;
  }
  const p = active();
  if (where === "tab") p.addTab(path);
  p.navigate(path);
  if (where !== "tab") p.focus();
}

function changed(dir: string, select?: string[]) {
  for (const p of panes) p.refreshIfShowing(dir, p === active() ? select : undefined);
  sidebar.refreshNode(dir);
}

function dropPaths(paths: string[], dest: string, move: boolean) {
  ops.transfer(move ? "move" : "copy", paths, dest).catch((e) => toast(errMsg(e), "error"));
}

function openFile(_p: Pane, e: Entry) {
  ops.open(e);
}

function runSearch(query: string, dirsOnly: boolean) {
  const p = active();
  const root = p.path;
  api
    .startSearch(root, { query, showHidden: settings.showHidden, dirsOnly })
    .then((id) => {
      if (p.tab.kind === "dir") p.addTab(root);
      p.beginSearch(root, query, dirsOnly, id);
      p.focus();
    })
    .catch((e) => toast(errMsg(e), "error"));
}

// ------------------------------------------------------------------ instant search (file index)
let indexStatus: IndexStatus | null = null;
let platformRoot = "/";
let homeDir = "";

function openFileFinder() {
  const p = active();
  openFinder({
    currentDir: () => (p.tab.kind === "dir" ? p.path : p.tab.search?.index?.scope ?? p.path),
    home: homeDir,
    status: () => indexStatus,
    reveal: (dir, select) => {
      active().navigate(dir, { select: select ?? null }).then(() => active().focus());
    },
  });
}
let searchSeq = 0;

/** Everything-style search on the in-memory index; results replace the active pane's search tab. */
async function instantSearch(query: string, dirsOnly: boolean, p: Pane = active()): Promise<boolean> {
  if (!settings.useIndex || indexStatus?.state !== "ready") return false;
  const q = query.trim();
  const tab = p.tab;
  const scope = settings.searchScope === "here" ? (tab.search?.index ? tab.search.index.scope : tab.kind === "dir" ? p.path : null) ?? p.path : null;
  if (!q) return true;
  const seq = ++searchSeq;
  const full = dirsOnly && !/(^|\s)(folder|dir):/i.test(q) ? `folder: ${q}` : q;
  try {
    const r = await api.indexSearch(full, scope, settings.showHidden);
    if (seq !== searchSeq) return true; // a newer keystroke won
    if (!r.ready) return false;
    p.showIndexResults(q, scope ?? platformRoot, scope, r.entries, r.total, r.elapsedMs);
    if (p === active()) pathChanged(p);
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
}

/** Index changed on disk: refresh visible index-search tabs (at most every 800 ms). */
let refreshTimer = 0;
function indexChanged() {
  if (refreshTimer) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = 0;
    for (const p of panes) {
      const s = p.tab.search;
      if (s?.index && s.query) {
        const saved = settings.searchScope;
        settings.searchScope = s.index.scope ? "here" : "all";
        instantSearch(s.query, false, p).finally(() => (settings.searchScope = saved));
      }
    }
  }, 800);
}

/** Ctrl+B: flat list of every file below the current folder, in place (TC "branch view"). */
function toggleBranch() {
  const p = active();
  const t = p.tab;
  if (t.search?.branch) {
    p.cancelSearch();
    const cur = p.cursorEntry();
    p.navigate(t.path, { select: cur && parentOf(cur.path) === t.path ? cur.path : null });
    return;
  }
  if (t.kind !== "dir") return toast("폴더에서만 펼쳐볼 수 있습니다.");
  runBranch(p);
}

function runBranch(p: Pane) {
  const root = p.path;
  api
    .startSearch(root, { query: "", showHidden: settings.showHidden, dirsOnly: false, filesOnly: true, maxResults: 200000 })
    .then((id) => {
      p.beginSearch(root, "", false, id, true);
      renderToolbar();
      p.focus();
    })
    .catch((e) => toast(errMsg(e), "error"));
}

/** Ctrl+Q: show the active pane's cursor item in place of the other pane. */
function toggleQuickView(on = !qv.on) {
  if (on === qv.on) return;
  if (on && afterEditor(() => toggleQuickView(true))) return;
  if (on && tp.on) toggleTerminal(false);
  if (on && sv.on) toggleSizeView(false);
  if (on && cv.on) closeCompare();
  if (on && dv.on) closeDecomp();
  qv.on = on;
  if (on) {
    if (settings.layout === 1) activeIdx = 0;
    const target = panes[activeIdx ? 0 : 1];
    target.el.append(qv.el);
    qv.reset();
    qv.show(active().cursorEntry());
  } else qv.el.remove();
  layoutPanes();
  panes.forEach((p) => p.render());
  renderToolbar();
  active().focus();
}

/** Folder for the built-in terminal: the folder under the cursor, else the pane's folder. */
function terminalDir(): string {
  const p = active();
  const e = p.cursorEntry();
  if (e && !e.isParent && e.isDir) return e.path;
  if (p.tab.kind === "search" && e && !e.isParent) return parentOf(e.path) ?? p.path;
  return p.path;
}

/** Ctrl+T: built-in terminal in place of the other pane.
 * Closed → open at the selected folder. Open, focus in the file pane → (re)open at the selected
 * folder and focus it. Open with focus in the terminal → hide (the shell keeps running). */
function toggleTerminal(on?: boolean, then?: () => void) {
  if (on === undefined) on = !(tp.on && tp.hasFocus());
  if (on && afterEditor(() => toggleTerminal(true, then))) return;
  if (!on) {
    if (!tp.on) return;
    tp.on = false;
    tp.max = false;
    tp.el.remove();
    layoutPanes();
    panes.forEach((p) => p.render());
    renderToolbar();
    active().focus();
    return;
  }
  if (qv.on) toggleQuickView(false);
  if (sv.on) toggleSizeView(false);
  if (cv.on) closeCompare();
  if (dv.on) closeDecomp();
  const dir = terminalDir();
  if (!tp.on) {
    tp.on = true;
    if (settings.layout === 1) activeIdx = 0;
    panes[activeIdx ? 0 : 1].el.append(tp.el);
    layoutPanes();
    panes.forEach((p) => p.render());
    renderToolbar();
  }
  tp.open(dir).then(() => then?.());
}

/** Folder size analysis (TreeSize-style) of `path`, shown in place of the other pane. */
function analyze(path: string) {
  if (afterEditor(() => analyze(path))) return;
  if (qv.on) toggleQuickView(false);
  if (tp.on) toggleTerminal(false);
  if (cv.on) closeCompare();
  if (dv.on) closeDecomp();
  if (!sv.on) {
    sv.on = true;
    if (settings.layout === 1) activeIdx = 0;
    panes[activeIdx ? 0 : 1].el.append(sv.el);
    layoutPanes();
    panes.forEach((p) => p.render());
  }
  sv.start(path);
}

function toggleSizeView(on: boolean) {
  if (on) return analyze(active().path);
  if (!sv.on) return;
  sv.on = false;
  sv.dispose();
  sv.el.remove();
  layoutPanes();
  panes.forEach((p) => p.render());
  active().focus();
}

/** WinMerge-style comparison in place of the other pane. Targets given → compare them;
 * none → just open (the last comparison stays), ready for items dropped on ① ②. */
function openCompare(a?: string, b?: string) {
  if (afterEditor(() => openCompare(a, b))) return;
  if (qv.on) toggleQuickView(false);
  if (tp.on) toggleTerminal(false);
  if (sv.on) toggleSizeView(false);
  if (dv.on) closeDecomp();
  const fresh = !cv.on;
  if (fresh) {
    cv.on = true;
    if (settings.layout === 1) activeIdx = 0;
    panes[activeIdx ? 0 : 1].el.append(cv.el);
    layoutPanes();
    panes.forEach((p) => p.render());
    renderToolbar();
  }
  if (a !== undefined || b !== undefined) cv.setTargets(a, b);
  // No targets given (toolbar button): just open, ready for folders / files dropped on ① ②.
  else cv.render();
  cv.focus();
}

/** JD-GUI style Java decompiler in place of the other pane; `path` → decompile it right away. */
function openDecomp(path?: string) {
  if (afterEditor(() => openDecomp(path))) return;
  if (qv.on) toggleQuickView(false);
  if (tp.on) toggleTerminal(false);
  if (sv.on) toggleSizeView(false);
  if (cv.on) closeCompare();
  if (!dv.on) {
    dv.on = true;
    if (settings.layout === 1) activeIdx = 0;
    panes[activeIdx ? 0 : 1].el.append(dv.el);
    layoutPanes();
    panes.forEach((p) => p.render());
    renderToolbar();
  }
  if (path) dv.open(path);
  else dv.render();
  dv.focus();
}

function closeDecomp() {
  if (!dv.on) return;
  dv.on = false;
  dv.hide();
  dv.el.remove();
  layoutPanes();
  panes.forEach((p) => p.render());
  renderToolbar();
  active().focus();
}

/** Hide the comparison (its result is kept: the 비교 button brings it back). */
function closeCompare() {
  if (!cv.on) return;
  cv.on = false;
  cv.max = false;
  cv.el.remove();
  layoutPanes();
  panes.forEach((p) => p.render());
  renderToolbar();
  active().focus();
}

// ------------------------------------------------------------------ context menu for entries
function entryMenu(p: Pane, x: number, y: number, onEntry: boolean) {
  const sel = p.selection();
  const e = onEntry ? p.cursorEntry() : undefined;
  const dir = p.tab.kind === "dir";
  const items: MenuItem[] = [];
  if (e && !e.isParent) {
    items.push({ label: e.isDir ? "열기" : "기본 프로그램으로 열기", shortcut: "Enter", action: () => p.enter() });
    if (e.isDir) {
      items.push({ label: "새 탭에서 열기", action: () => p.addTab(e.path) });
      items.push({ label: "용량 분석", icon: ICONS.pie, action: () => analyze(e.path) });
      if (settings.layout === 2) items.push({ label: "반대 패널에서 열기", action: () => other()!.navigate(e.path) });
    }
    if (p.tab.kind === "search") items.push({ label: "들어있는 폴더로 이동", action: () => p.navigate(parentOf(e.path)!, { select: e.path }) });
    items.push({ label: isMac() ? "Finder에서 보기" : "탐색기에서 보기", action: () => ops.reveal(e) });
    if (!e.isDir && isDecompilable(e.name)) items.push({ label: "Java 디컴파일", icon: ICONS.java, action: () => openDecomp(e.path) });
    if (sel.length === 2) items.push({ label: "선택한 두 항목 비교", shortcut: MOD + "Shift+D", icon: ICONS.compare, action: () => openCompare(sel[0].path, sel[1].path) });
    else {
      items.push({ label: "비교 대상 ①로 지정", icon: ICONS.compare, action: () => openCompare(e.path) });
      items.push({ label: "비교 대상 ②로 지정", icon: ICONS.compare, action: () => openCompare(undefined, e.path) });
    }
    if (!e.isDir) {
      items.push({ label: "vi로 편집", shortcut: "F4", icon: ICONS.rename, action: () => editFile(e.path) });
      items.push({ label: "터미널에서 vim으로 열기", action: () => toggleTerminal(true, () => tp.runOn("vim", e.path)) });
    }
    items.push({ label: e.isDir ? "이 폴더에서 내장 터미널" : "이 위치에서 내장 터미널", shortcut: "Ctrl+T", icon: ICONS.terminal, action: () => toggleTerminal(true) });
    items.push({ label: e.isDir ? "이 폴더에서 외부 터미널 열기" : "이 위치에서 외부 터미널 열기", shortcut: TERM_KEY, action: () => ops.terminalAt(e) });
    items.push("sep");
    items.push({ label: "잘라내기", shortcut: MOD + "X", action: () => ops.clip("move") });
    items.push({ label: "복사", shortcut: MOD + "C", action: () => ops.clip("copy") });
  }
  items.push({ label: "붙여넣기", shortcut: MOD + "V", disabled: !ops.clipboard || !dir, action: () => ops.paste() });
  if (sel.length) {
    items.push("sep");
    if (settings.layout === 2) {
      items.push({ label: "반대 패널로 복사…", shortcut: "F5", action: () => ops.toOther("copy") });
      items.push({ label: "반대 패널로 이동…", shortcut: "F6", action: () => ops.toOther("move") });
    }
    items.push({ label: "이름 바꾸기…", shortcut: "F2", action: () => ops.rename() });
    items.push({ label: "경로 복사", shortcut: MOD + "Shift+C", action: () => ops.copyPaths() });
    if (e?.isDir && !e.isParent) items.push({ label: "즐겨찾기에 추가", action: () => sidebar.addFavorite(e.path) });
    items.push({ label: settings.useTrash ? "휴지통으로 보내기" : "삭제", shortcut: "Del", danger: true, action: () => ops.delete() });
    items.push({ label: "영구 삭제…", shortcut: "Shift+Del", danger: true, action: () => ops.delete(true) });
  }
  if (dir) {
    items.push("sep");
    items.push({ label: "새 폴더…", shortcut: "F7", action: () => ops.newFolder() });
    items.push({ label: "새 파일…", shortcut: "Shift+F4", action: () => ops.newFile() });
    items.push({ label: "새로 고침", shortcut: MOD + "R", action: () => p.refresh() });
    if (!e || e.isParent) {
      items.push({ label: "이 폴더 용량 분석", icon: ICONS.pie, action: () => analyze(p.path) });
      if (settings.layout === 2 && panes[0].tab.kind === "dir" && panes[1].tab.kind === "dir")
        items.push({ label: "양쪽 패널 폴더 비교", shortcut: MOD + "Shift+D", icon: ICONS.compare, action: () => openCompare(panes[0].path, panes[1].path) });
      items.push({ label: "여기서 내장 터미널", shortcut: "Ctrl+T", icon: ICONS.terminal, action: () => toggleTerminal(true) });
      items.push({ label: "여기서 외부 터미널 열기", shortcut: TERM_KEY, action: () => ops.terminalAt() });
    }
  }
  if (e && !e.isParent) {
    items.push("sep");
    items.push({ label: "속성", shortcut: "Alt+Enter", action: () => ops.properties(e) });
  }
  menu(x, y, items);
}

// ------------------------------------------------------------------ toolbar & status bar
// Windows has no native title bar (tauri.windows.conf.json): the toolbar is the drag area and carries
// the window buttons. Buttons inside it still click; double-clicking empty space maximizes.
const FRAMELESS = isWin();
const toolbar = h("header", { class: "toolbar", ...(FRAMELESS ? { "data-tauri-drag-region": "deep" } : {}) });
let maximized = false;

function windowControls() {
  const win = getCurrentWindow();
  const btn = (icon: string, title: string, action: () => void, cls = "") => {
    const b = h("button", { class: `wc-btn ${cls}`, title, html: icon });
    b.addEventListener("click", action);
    return b;
  };
  return h(
    "div",
    { class: "wc-group" },
    btn(ICONS.winMin, "최소화", () => win.minimize().catch(() => {})),
    btn(maximized ? ICONS.winRestore : ICONS.winMax, maximized ? "이전 크기로" : "최대화", () => win.toggleMaximize().catch(() => {})),
    btn(ICONS.winClose, "닫기", () => win.close().catch(() => {}), "wc-close"),
  );
}
const statusbar = h("footer", { class: "statusbar" });

function tbtn(icon: string, title: string, action: () => void, opts: { on?: boolean; label?: string; disabled?: boolean } = {}) {
  const b = h("button", { class: "tb-btn" + (opts.on ? " on" : ""), title, html: icon + (opts.label ? `<span>${opts.label}</span>` : ""), disabled: !!opts.disabled });
  b.addEventListener("click", action);
  return b;
}

function renderToolbar() {
  const p = active();
  const t = p?.tab;
  toolbar.replaceChildren(
    h(
      "div",
      { class: "tb-group" },
      tbtn(ICONS.sidebar, `사이드바 (${MOD}Shift+B)`, toggleSidebar, { on: settings.sidebarVisible }),
      tbtn(ICONS.back, "뒤로 (Alt+←)", () => active().back(), { disabled: !t || (t.hIndex <= 0 && t.kind === "dir") }),
      tbtn(ICONS.forward, "앞으로 (Alt+→)", () => active().forward(), { disabled: !t || t.hIndex >= t.history.length - 1 }),
      tbtn(ICONS.up, "상위 폴더 (Backspace)", () => active().goUp()),
      tbtn(ICONS.refresh, `새로 고침 (${MOD}R)`, refreshAll),
    ),
    h(
      "div",
      { class: "tb-group" },
      tbtn(ICONS.search, `파일 찾기 — 전체 디스크 즉시 검색 (${MOD}Shift+P)`, openFileFinder, { label: "파일 찾기" }),
      tbtn(ICONS.starFill, `Chrome 북마크 검색 (${MOD}Shift+O)`, () => openBookmarks(), { label: "북마크" }),
      tbtn(ICONS.compare, `폴더·파일 비교 — WinMerge 방식 (${MOD}Shift+D)\n파일·폴더를 ① ② 칸에 끌어다 놓아 비교`, () => (cv.on ? closeCompare() : openCompare()), { label: "비교", on: cv.on }),
      tbtn(ICONS.java, "Java 디컴파일 — jar · war · class를 끌어다 놓으면 전부 디컴파일", () => (dv.on ? closeDecomp() : openDecomp()), { label: "디컴파일", on: dv.on }),
    ),
    // File actions (new folder, copy, rename, delete, quick view, terminal…) live in the panes:
    // F-keys, shortcuts and the right-click menu — see F1.
    h("div", { class: "tb-spacer" }),
    h(
      "div",
      { class: "tb-group" },
      tbtn(ICONS.one, `1열 (${MOD}1)`, () => setLayout(1), { on: settings.layout === 1 }),
      tbtn(ICONS.two, `2열 (${MOD}2)`, () => setLayout(2), { on: settings.layout === 2 }),
      tbtn(ICONS.swap, `패널 바꾸기 (${MOD}U)`, swapPanes, { disabled: settings.layout === 1 }),
    ),
    h(
      "div",
      { class: "tb-group" },
      tbtn(ICONS.eye, `숨김 파일 (${isMac() ? "⌘⇧." : "Ctrl+H"})`, toggleHidden, { on: settings.showHidden }),
      tbtn(ICONS.theme, "테마", (e?: unknown) => themeMenu(e as MouseEvent)),
      tbtn(ICONS.settings, `설정 (${MOD},)`, openSettings),
      tbtn(ICONS.tools, "시스템 도구 (F9)", openSystemTools),
      tbtn(ICONS.keyboard, "단축키 (F1)", showHelp),
    ),
    FRAMELESS ? windowControls() : "",
  );
}

function renderStatusbar() {
  const fontBox = h("div", { class: "font-ctl", title: "휠로 글꼴 크기 조절 (어디서나 Ctrl+휠)" });
  const minus = h("button", { class: "fc-btn", title: `작게 (${MOD}-)` }, "−");
  const plus = h("button", { class: "fc-btn", title: `크게 (${MOD}+)` }, "+");
  const val = h("button", { class: "fc-val", title: "글꼴 설정" }, `${primaryName(FONTS.find((f) => f.id === settings.font) ?? { id: "", label: "", family: settings.font.replace("custom:", "") })} · ${settings.fontSize}px`);
  minus.addEventListener("click", () => setFontSize(settings.fontSize - 1));
  plus.addEventListener("click", () => setFontSize(settings.fontSize + 1));
  val.addEventListener("click", openSettings);
  fontBox.append(h("span", { class: "fc-ic", html: ICONS.font }), minus, val, plus);
  fontBox.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      wheelZoom(e);
    },
    { passive: false },
  );
  const clip = ops.clipboard ? h("span", { class: "sb-clip" }, `클립보드: ${ops.clipboard.paths.length}개 (${ops.clipboard.op === "copy" ? "복사" : "잘라내기"})`) : null;
  const theme = h("button", { class: "sb-theme" }, themeById(settings.theme).label);
  theme.addEventListener("click", (e) => themeMenu(e));
  statusbar.replaceChildren(h("span", { class: "sb-hint" }, `F5 복사 · F6 이동 · F7 새 폴더 · F2 이름 · Del 삭제 · ${isMac() ? "⌃" : "Ctrl+"}Q 빠른 보기 · ${isMac() ? "⌃" : "Ctrl+"}T 터미널 · ${isMac() ? "⌃" : "Ctrl+"}B 펼침 · F9 시스템 도구 · F1 단축키`), h("span", { class: "tb-spacer" }), clip ?? "", theme, fontBox);
}

let wheelAcc = 0;
function wheelZoom(e: WheelEvent) {
  // Mouse wheels send ~100 per notch; trackpads/pinch send many small deltas.
  wheelAcc += e.deltaY;
  const step = 50;
  while (Math.abs(wheelAcc) >= step) {
    setFontSize(settings.fontSize + (wheelAcc < 0 ? 1 : -1));
    wheelAcc -= Math.sign(wheelAcc) * step;
  }
}

function themeMenu(e?: MouseEvent) {
  const r = (e?.currentTarget as HTMLElement | undefined)?.getBoundingClientRect();
  const x = r ? r.left : innerWidth - 240;
  const y = r ? (r.top > innerHeight / 2 ? r.top - 10 - THEMES.length * 30 : r.bottom + 4) : 50;
  menu(
    x,
    y,
    THEMES.map((t) => ({
      label: t.label,
      checked: t.id === settings.theme,
      icon: `<span class="swatch" style="background:${t.seed.bg};border-color:${t.seed.accent}"></span>`,
      action: () => {
        settings.theme = t.id;
        applyAppearance();
        saveSoon();
      },
    })),
  );
}

function toggleSidebar() {
  settings.sidebarVisible = !settings.sidebarVisible;
  layoutPanes();
  renderToolbar();
  saveSoon();
}

function toggleHidden() {
  settings.showHidden = !settings.showHidden;
  for (const p of panes) for (const t of p.tabs) if (t.kind === "dir") t.loaded = false;
  panes.forEach((p) => p.refresh());
  sidebar.reloadTree();
  renderToolbar();
  saveSoon();
  toast(settings.showHidden ? "숨김 파일 표시" : "숨김 파일 숨김", "info", 1200);
}

function refreshAll() {
  const p = active();
  if (p.tab.search?.branch) runBranch(p);
  qv.reset();
  panes.forEach((x) => x.refresh());
  sidebar.refreshNode(active().path);
}

function swapPanes() {
  if (settings.layout !== 2) return;
  const [a, b] = panes;
  const pa = a.path;
  const pb = b.path;
  if (a.tab.kind === "dir" && b.tab.kind === "dir") {
    a.navigate(pb);
    b.navigate(pa);
  }
}

// ------------------------------------------------------------------ settings dialog
function openSettings() {
  const body = h("div", { class: "settings" });
  const row = (label: string, ctl: HTMLElement, hint?: string) =>
    body.append(h("div", { class: "set-row" }, h("label", { class: "set-label" }, label), h("div", { class: "set-ctl" }, ctl, hint ? h("div", { class: "set-hint" }, hint) : null)));

  // theme
  const themeSel = h("div", { class: "theme-grid" });
  const drawThemes = () => {
    themeSel.replaceChildren();
    for (const t of THEMES) {
      const b = h(
        "button",
        { class: "theme-card" + (t.id === settings.theme ? " on" : ""), style: `background:${t.seed.bg};color:${t.seed.text};border-color:${t.id === settings.theme ? t.seed.accent : t.seed.panel}` },
        h("span", { class: "tc-bar", style: `background:${t.seed.panel}` }, h("i", { style: `background:${t.seed.accent}` }), h("i", { style: `background:${t.seed.match}` })),
        h("span", { class: "tc-name" }, t.label),
      );
      b.addEventListener("click", () => {
        settings.theme = t.id;
        applyAppearance();
        drawThemes();
        saveSoon();
      });
      themeSel.append(b);
    }
  };
  drawThemes();
  row("테마", themeSel);

  // font family
  const sel = h("select", { class: "input" });
  for (const f of FONTS) {
    const ok = f.bundled || isInstalled(primaryName(f));
    const o = h("option", { value: f.id }, f.label + (ok ? "" : " (설치 안 됨)"));
    sel.append(o);
  }
  sel.append(h("option", { value: "custom" }, "직접 입력…"));
  const custom = h("input", { class: "input", type: "text", placeholder: "글꼴 이름 (예: D2Coding ligature)", spellcheck: "false" });
  const isCustom = settings.font.startsWith("custom:");
  sel.value = isCustom ? "custom" : settings.font;
  custom.value = isCustom ? settings.font.slice(7) : "";
  custom.hidden = !isCustom;
  const preview = h("div", { class: "font-preview" }, "가나다 ABC abc 0123 — 파일 탐색기 filetree.rs");
  const applyFont = () => {
    settings.font = sel.value === "custom" ? "custom:" + custom.value.trim() : sel.value;
    custom.hidden = sel.value !== "custom";
    applyAppearance();
    saveSoon();
  };
  sel.addEventListener("change", applyFont);
  custom.addEventListener("input", applyFont);
  row("글꼴", h("div", { class: "stack" }, sel, custom, preview));

  // font size
  const size = h("input", { type: "range", min: String(FONT_MIN), max: String(FONT_MAX), step: "1" });
  size.value = String(settings.fontSize);
  const sizeVal = h("span", { class: "size-val" }, settings.fontSize + "px");
  size.addEventListener("input", () => {
    setFontSize(Number(size.value));
    sizeVal.textContent = settings.fontSize + "px";
  });
  const sizeBox = h("div", { class: "inline" }, size, sizeVal);
  sizeBox.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      wheelZoom(e);
      size.value = String(settings.fontSize);
      sizeVal.textContent = settings.fontSize + "px";
    },
    { passive: false },
  );
  row("글꼴 크기", sizeBox, `이 위에서 휠, 또는 어디서나 ${isMac() ? "⌘/Ctrl" : "Ctrl"}+휠 · ${MOD}+ / ${MOD}- / ${MOD}0`);

  // density
  const dens = h("div", { class: "seg" });
  const drawDens = () => {
    dens.replaceChildren();
    for (const [k, l] of [["compact", "좁게"], ["normal", "보통"], ["relaxed", "넓게"]] as [Density, string][]) {
      const b = h("button", { class: "seg-btn" + (settings.density === k ? " on" : "") }, l);
      b.addEventListener("click", () => {
        settings.density = k;
        applyAppearance();
        drawDens();
        saveSoon();
      });
      dens.append(b);
    }
  };
  drawDens();
  row("행 간격", dens);

  const toggle = (label: string, key: "showHidden" | "dirsFirst" | "useTrash" | "confirmDelete" | "colorByType" | "useIndex", after?: () => void) => {
    const cb = h("input", { type: "checkbox" });
    cb.checked = settings[key];
    cb.addEventListener("change", () => {
      if (key === "showHidden") toggleHidden();
      else settings[key] = cb.checked;
      after?.();
      saveSoon();
    });
    return h("label", { class: "check" }, cb, label);
  };
  const term = h("input", { class: "input", type: "text", spellcheck: "false", placeholder: isMac() ? "Terminal (기본) · 예: iTerm, Warp" : "기본: Windows Terminal → cmd · 예: pwsh.exe" });
  term.value = settings.terminal;
  term.addEventListener("input", () => {
    settings.terminal = term.value;
    saveSoon();
  });
  const shellIn = h("input", { class: "input", type: "text", spellcheck: "false", placeholder: isMac() ? "자동 ($SHELL, 보통 zsh)" : "자동 (pwsh → powershell → cmd)" });
  shellIn.value = settings.shell;
  shellIn.addEventListener("input", () => {
    settings.shell = shellIn.value;
    saveSoon();
  });
  row("내장 터미널 셸", shellIn, "Ctrl+T 터미널에서 실행할 셸 (이름 또는 전체 경로). 비우면 자동 — 다음에 여는 터미널부터 적용");
  const javaIn = h("input", { class: "input", type: "text", spellcheck: "false", placeholder: "자동 (JAVA_HOME · PATH · 설치 폴더에서 Java 17+)" });
  javaIn.value = settings.javaPath;
  javaIn.addEventListener("input", () => {
    settings.javaPath = javaIn.value;
    saveSoon();
  });
  const javaState = h("span", { class: "dim" }, "");
  const javaCheck = h("button", { class: "btn" }, "확인");
  javaCheck.addEventListener("click", () => {
    javaState.textContent = "찾는 중…";
    invoke<{ path: string; version: number }>("java_info", { javaPath: settings.javaPath })
      .then((j) => (javaState.textContent = `Java ${j.version} · ${j.path}`))
      .catch((e) => (javaState.textContent = errMsg(e)));
  });
  const clearCache = h("button", { class: "btn" }, "디컴파일 캐시 지우기");
  clearCache.addEventListener("click", () => {
    invoke<number>("decompile_clear")
      .then((n) => toast(`디컴파일 캐시 ${fmtSize(n)}를 지웠습니다`))
      .catch((e) => toast(errMsg(e), "error"));
  });
  row("Java 경로 (디컴파일)", h("div", { class: "stack" }, javaIn, h("div", { class: "row-gap" }, javaCheck, clearCache), javaState), "java 실행 파일 또는 JDK 폴더. 비우면 자동으로 찾습니다 (Java 17 이상 필요)");
  row("외부 터미널", term, isMac() ? "open -a 로 여는 앱 이름. 비우면 Terminal.app" : "실행 파일 이름 또는 전체 경로. 비우면 Windows Terminal, 없으면 cmd");

  row(
    "동작",
    h(
      "div",
      { class: "stack" },
      toggle("숨김 파일 표시", "showHidden"),
      toggle("빠른 파일 검색 색인 (Everything 방식, 메모리 약 70MB/100만 개)", "useIndex", () => {
        if (settings.useIndex) api.indexStart().then((st) => sidebar.setIndexStatus(st), () => {});
        else sidebar.setIndexStatus(indexStatus);
      }),
      toggle("확장자별 파일 이름 색 표시", "colorByType", () => panes.forEach((p) => p.render())),
      toggle("폴더를 먼저 정렬", "dirsFirst", () =>
        panes.forEach((p) => {
          p.tabs.forEach((t) => p.rebuild(t));
          p.render();
        }),
      ),
      toggle("삭제 시 휴지통 사용", "useTrash"),
      toggle("휴지통으로 보내기 전에 확인", "confirmDelete"),
    ),
  );
  modal({ title: "설정", body, buttons: [{ label: "닫기", value: true, primary: true }], wide: true });
}

function showHelp() {
  const C = isMac() ? "⌃" : "Ctrl+"; // TC keys that stay on Control on macOS (⌘Q quits the app)
  const groups: [string, [string, string][]][] = [
    [
      "탐색",
      [
        ["Enter / 더블클릭", "열기 (파일은 기본 프로그램)"],
        ["Backspace / Alt+↑", "상위 폴더"],
        [isMac() ? "⌘↑ / ⌘↓" : "Alt+↑", isMac() ? "상위 폴더 / 열기" : "상위 폴더"],
        [isMac() ? "Alt+← → / ⌘[ ]" : "Alt+← / Alt+→", "뒤로 / 앞으로"],
        ["Tab", "반대 패널로 전환"],
        [`${MOD}L / 경로 막대 클릭`, "경로 직접 입력 (~ 지원)"],
        [isMac() ? "⌘T / ⌘W" : "Ctrl+Shift+T / Ctrl+W", "새 탭 / 탭 닫기"],
        ["Ctrl+Tab / Ctrl+Shift+Tab", "다음 / 이전 탭"],
        [`${MOD}1 / ${MOD}2`, "1열 / 2열"],
        [`${MOD}U`, "좌우 패널 바꾸기"],
        [`${MOD}Shift+B`, "사이드바 보이기/숨기기"],
        [`${MOD}R`, "새로 고침"],
        ["글자 입력", "이름으로 바로 이동"],
        ["마우스 뒤로/앞으로 버튼", "뒤로 / 앞으로"],
      ],
    ],
    [
      "선택",
      [
        ["Space", "표시 토글 + 폴더 크기 계산"],
        ["Insert", "표시 토글 후 아래로"],
        ["Shift+↑↓ / Shift+클릭", "범위 선택"],
        [`${MOD}클릭`, "하나씩 추가 선택"],
        [`${MOD}A`, "모두 선택"],
        ["+ / -", "패턴으로 선택 / 해제 (*.txt)"],
        ["Esc", "선택·필터 해제, 검색 중지"],
      ],
    ],
    [
      "파일 작업",
      [
        ["F5 / F6", "반대 패널로 복사 / 이동"],
        ["F7 / Shift+F4", "새 폴더 / 새 파일"],
        [`${MOD}Shift+N`, "새 폴더"],
        ["F2 / Shift+F6", "이름 바꾸기"],
        ["F3", "기본 프로그램으로 열기"],
        ["F4 / 우클릭 › vi로 편집", "내장 vi 편집기 (:w 저장 · :q 닫기 · :wq · :q! · Ctrl/⌘+S)"],
        ["vi › :set nu / rnu / nonu", "줄 번호 · 상대 줄 번호 · 끄기 (편집기 머리글의 [줄 번호] 버튼으로도 전환)"],
        [isMac() ? "Delete / F8 / ⌘⌫" : "Delete / F8", "휴지통으로"],
        ["Shift+Delete / Shift+F8", "영구 삭제"],
        [`${MOD}C / ${MOD}X / ${MOD}V`, "복사 / 잘라내기 / 붙여넣기"],
        [`${MOD}Shift+C`, "경로 복사"],
        ["끌어서 놓기", "복사 (Shift 누르면 이동)"],
        ["Alt+Enter", "속성"],
        [`${C}T`, "내장 터미널 (선택 폴더에서, 반대 패널에 표시)"],
        [`${C}T (터미널 안에서)`, "터미널 숨기기 (셸은 계속 실행)"],
        ["Ctrl+Shift+Enter / 머리글 더블클릭", "터미널 넓게 보기 ↔ 원래 크기"],
        ["사이드바 [용량 분석] / 우클릭", "폴더 용량 분석 (병렬, 반대 패널에 표시)"],
        [`${MOD}\``, "외부 터미널 앱에서 열기"],
      ],
    ],
    [
      "보기 · 검색",
      [
        [`${C}Q`, "빠른 보기 (반대 패널에 내용 표시)"],
        ["빠른 보기 › 소스 보기", "md 미리보기 ↔ 소스 전환"],
        [`${C}B`, "하위 폴더 파일 모두 펼쳐보기 (다시 누르면 복귀)"],
        [`${MOD}F`, "현재 목록 필터"],
        [`${MOD}K`, "트리 필터"],
        [`${MOD}Shift+F`, "빠른 파일 검색 (입력하는 즉시 색인에서 찾기)"],
        ["검색 문법", "단어 AND · *.pdf · ext:pdf;docx · file: · folder: · !제외 · size:>10mb · src/main (경로)"],
        [`${MOD}D`, "즐겨찾기에 추가"],
        [`${MOD}Shift+P`, "파일 찾기 (Spotlight 방식, 색인에서 즉시) — ⏎ 열기 · ⌘/Ctrl+⏎ 패널에서 보기"],
        [`${MOD}Shift+O`, "Chrome 북마크 검색 (초성 ㄱㅎ 가능) — ⏎ 열기 · ⇧⏎ Chrome · ⌘/Ctrl+⏎ 복사"],
        [`${MOD}Shift+D`, "폴더·파일 비교 (WinMerge 방식) — 파일·폴더를 ① ② 칸에 끌어다 놓기 · 두 항목 선택 후 누르면 바로 비교"],
        ["비교 › ↑↓ ←→ / ⏎", "폴더 트리 이동 · 펼치기 / 파일 내용 비교 (Esc: 폴더 비교로)"],
        ["비교 › Alt+↓ / Alt+↑ (F7 / ⇧F7)", "다음 / 이전 차이"],
        ["툴바 [디컴파일] · jar 오른쪽 클릭", "Java 디컴파일 (jd-gui 방식) — jar · war · ear · class를 끌어다 놓으면 전부 디컴파일, 글자 입력: 클래스 찾기"],
        ["비교 › jar 두 개", "디컴파일해서 소스끼리 비교 (주석 없음, MANIFEST 등 빌드 정보 제외)"],
        [isMac() ? "⌘⇧. / ⌃H" : "Ctrl+H", "숨김 파일 표시"],
      ],
    ],
    [
      "화면 · 기타",
      [
        [`${MOD}휠 (어디서나)`, "글꼴 크기"],
        [`${MOD}+ / ${MOD}- / ${MOD}0`, "글꼴 크게 / 작게 / 기본"],
        ["상태바 글꼴 영역 위 휠", "글꼴 크기"],
        [`${MOD},`, "설정 (테마·글꼴·터미널)"],
        ["F9", "시스템 도구 (제어판·네트워크·디스크…)"],
        ["F1", "이 단축키 목록"],
      ],
    ],
  ];
  const body = h("div", { class: "help" });
  for (const [title, items] of groups) {
    const g = h("div", { class: "help-group" }, h("div", { class: "help-title" }, title));
    for (const [k, v] of items) g.append(h("div", { class: "help-row" }, h("kbd", {}, k), h("span", {}, v)));
    body.append(g);
  }
  modal({ title: "단축키", body, buttons: [{ label: "닫기", value: true, primary: true }], wide: true });
}

// ------------------------------------------------------------------ keyboard
function inField(t: EventTarget | null) {
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement;
}

/** Shortcut key by physical position, so Ctrl+Q etc. also work with the Korean input source
 * (where e.key is "ㅂ" and the IME may report the event as composing). */
function shortcutKey(e: KeyboardEvent): string {
  const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code);
  if (m) return (m[1] ?? m[2]).toLowerCase();
  const byCode: Record<string, string> = { Backquote: "`", Minus: "-", Equal: "=", Comma: ",", Period: ".", BracketLeft: "[", BracketRight: "]", NumpadAdd: "+", NumpadSubtract: "-" };
  if (byCode[e.code]) return byCode[e.code];
  return e.key.length === 1 ? e.key.toLowerCase() : e.key;
}

function onKey(e: KeyboardEvent) {
  const modified = e.ctrlKey || e.metaKey || e.altKey;
  if (isModalOpen() || (e.isComposing && !modified)) return;
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  const k = modified ? shortcutKey(e) : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const p = active();
  const run = (f: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    f();
  };
  const ctrlT = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && k === "t";

  // Built-in terminal has focus: every key goes to the shell except Ctrl+T (hide).
  const ctrlShiftEnter = e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.key === "Enter";
  // Built-in editor has focus: every key belongs to it (vi modes, :commands, Esc).
  if (ed.hasFocus()) return;
  // Compare view has focus: its own keys (↑↓, Enter, Alt+↓, F7…) never reach the file panes.
  if ((cv.hasFocus() || dv.hasFocus()) && !(e.metaKey || e.ctrlKey) && e.key !== "F1") return;
  if (tp.hasFocus()) {
    if (ctrlT) return run(() => toggleTerminal());
    if (ctrlShiftEnter) return run(() => tp.toggleMax());
    if (isMac() && e.metaKey && (k === "=" || k === "+" || k === "-" || k === "0"))
      return run(() => setFontSize(k === "0" ? 13 : settings.fontSize + (k === "-" ? -1 : 1)));
    return;
  }

  // Shortcuts that also work while typing in a field.
  if (mod && !e.altKey) {
    if (k === "k" && !e.shiftKey) return run(() => sidebar.focusInput("tree"));
    if (k === "f" && e.shiftKey) return run(() => sidebar.focusInput("files"));
    if (k === "=" || k === "+") return run(() => setFontSize(settings.fontSize + 1));
    if (k === "-") return run(() => setFontSize(settings.fontSize - 1));
    if (k === "0") return run(() => setFontSize(13));
    if (k === ",") return run(openSettings);
    if (k === "o" && e.shiftKey) return run(() => openBookmarks());
    if (k === "p" && e.shiftKey) return run(openFileFinder);
    if (k === "d" && e.shiftKey) return run(() => {
      if (cv.on && cv.hasFocus()) return closeCompare();
      const sel = active().selection();
      if (sel.length === 2) openCompare(sel[0].path, sel[1].path);
      else openCompare();
    });
  }
  if (inField(e.target)) return;

  if (ctrlT) return run(() => toggleTerminal());
  if (ctrlShiftEnter && tp.on) return run(() => tp.toggleMax());
  if (mod && e.shiftKey && !e.altKey && k === "t") return run(() => p.addTab()); // new tab on Windows (Ctrl+T = terminal)

  if (mod && !e.altKey) {
    if (e.shiftKey && k === "c") return run(() => ops.copyPaths());
    if (e.shiftKey && k === "n") return run(() => ops.newFolder());
    if (e.shiftKey && k === ".") return run(toggleHidden);
    if (!e.shiftKey) {
      switch (k) {
        case "c":
          return run(() => ops.clip("copy"));
        case "x":
          return run(() => ops.clip("move"));
        case "v":
          return run(() => ops.paste());
        case "f":
          return run(() => p.focusFilter());
        case "l":
          return run(() => p.editPath());
        case "t":
          return run(() => p.addTab());
        case "w":
          return run(() => p.closeTab());
        case "r":
          return run(refreshAll);
        case "d":
          return run(() => sidebar.addFavorite(p.path));
        case "`":
        case "₩": // same key with the Korean input source on macOS
        {
          const en = p.cursorEntry();
          return run(() => ops.terminalAt(p.tab.kind === "search" && en && !en.isParent ? en : undefined));
        }
        case "b":
          return run(toggleBranch);
        case "u":
          return run(swapPanes);
        case "1":
          return run(() => setLayout(1));
        case "2":
          return run(() => setLayout(2));
        case "Backspace":
          if (isMac()) return run(() => ops.delete());
          break;
        case "[":
          return run(() => p.back());
        case "]":
          return run(() => p.forward());
      }
    }
  }
  if (e.ctrlKey && k === "h" && !e.shiftKey) return run(toggleHidden);
  // TC keys. Ctrl (not ⌘) on macOS too: ⌘Q quits the app.
  if (e.ctrlKey && !e.altKey && !e.shiftKey && k === "q") return run(() => toggleQuickView());
  if (e.ctrlKey && !e.altKey && !e.shiftKey && k === "b") return run(toggleBranch);
  if ((e.ctrlKey || mod) && e.shiftKey && !e.altKey && k === "b") return run(toggleSidebar);
  if (e.ctrlKey && e.key === "Tab") return run(() => p.selectTab(p.active + (e.shiftKey ? -1 : 1)));
  if (e.altKey && e.key === "Enter") {
    const en = p.cursorEntry();
    if (en && !en.isParent) return run(() => ops.properties(en));
  }

  // Function keys (prevent WebView defaults like F5 reload / F7 caret browsing).
  switch (e.key) {
    case "F1":
      return run(showHelp);
    case "F9":
      return run(openSystemTools);
    case "F2":
      return run(() => ops.rename());
    case "F4":
      if (e.shiftKey) return run(() => ops.newFile());
      return run(() => {
        const en = p.cursorEntry();
        if (en && !en.isDir) editFile(en.path);
      });
    case "F3":
      return run(() => {
        const en = p.cursorEntry();
        if (en && !en.isDir) ops.open(en);
      });
    case "F5":
      return run(() => (settings.layout === 2 ? ops.toOther("copy") : refreshAll()));
    case "F6":
      if (e.shiftKey) return run(() => ops.rename());
      return run(() => settings.layout === 2 && ops.toOther("move"));
    case "F7":
      return run(() => ops.newFolder());
    case "F8":
      return run(() => ops.delete(e.shiftKey));
    case "Delete":
      return run(() => ops.delete(e.shiftKey));
    case "Tab":
      if (sidebar.el.contains(document.activeElement)) return;
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        return run(() => {
          if (ed.on) ed.focus();
          else if (tp.on) tp.focus();
          else if (sv.on) sv.el.querySelector<HTMLElement>(".sv-body")?.focus();
          else if (cv.on) cv.focus();
          else if (dv.on) dv.focus();
          else if (qv.on) qv.el.querySelector<HTMLElement>(".qv-body")?.focus();
          else if (settings.layout === 2) {
            activate(panes[activeIdx ? 0 : 1]);
            active().focus();
          } else sidebar.focusInput();
        });
      }
  }
  if (!mod && !e.altKey && (e.key === "+" || e.key === "-") && p.hasFocus()) return run(() => ops.markPattern(e.key === "+"));

  // Sidebar body handles its own keys; everything else goes to the active pane.
  if (sidebar.el.contains(document.activeElement)) return;
  if (p.handleKey(e)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

// ------------------------------------------------------------------ splitters
function splitter(el: HTMLElement, onMove: (x: number) => void) {
  el.addEventListener("mousedown", (e) => {
    e.preventDefault();
    document.body.classList.add("resizing");
    const move = (ev: MouseEvent) => onMove(ev.clientX);
    const up = () => {
      document.body.classList.remove("resizing");
      removeEventListener("mousemove", move);
      removeEventListener("mouseup", up);
      saveSoon();
    };
    addEventListener("mousemove", move);
    addEventListener("mouseup", up);
  });
}

// ------------------------------------------------------------------ start
async function start() {
  const plat = await api.platform();
  setPlatform(plat.sep, plat.os === "windows");
  installDragEmulation();
  platformRoot = plat.os === "windows" ? "C:\\" : "/";
  homeDir = plat.home;
  document.body.dataset.os = plat.os;
  await loadSettings(plat.home);

  const host: PaneHost = {
    activate,
    pathChanged,
    openFile,
    contextMenu: entryMenu,
    dropPaths,
    isActive: (p) => p === active(),
    rendered: (p) => {
      if (qv.on && p === active()) qv.show(p.cursorEntry());
      if (tp.on && p === active()) tp.folderChanged();
    },
  };
  panes = [new Pane(0, host, settings.panes[0]), new Pane(1, host, settings.panes[1])];
  activeIdx = settings.layout === 2 ? settings.activePane : 0;

  sidebar = new Sidebar({
    navigate,
    activePath: () => active().path,
    runSearch,
    dropPaths,
    focusPane: () => active().focus(),
    analyze,
    instantSearch: (q, dirsOnly) => instantSearch(q, dirsOnly),
    rebuildIndex: () => api.indexRebuild().catch((e) => toast(errMsg(e), "error")),
  });

  const sbSplit = h("div", { class: "splitter" });
  const paneSplit = h("div", { class: "splitter" });
  const panesEl = h("div", { class: "panes" }, panes[0].el, paneSplit, panes[1].el);
  const main = h("div", { class: "main" }, sidebar.el, sbSplit, panesEl);
  document.body.append(h("div", { class: "app" }, toolbar, main, statusbar));
  splitter(sbSplit, (x) => {
    settings.sidebarWidth = Math.max(180, Math.min(600, x));
    layoutPanes();
  });
  splitter(paneSplit, (x) => {
    const r = panesEl.getBoundingClientRect();
    settings.splitRatio = Math.max(0.2, Math.min(0.8, (x - r.left) / r.width));
    layoutPanes();
  });

  document.body.classList.toggle("one-col", settings.layout === 1);
  layoutPanes();
  applyAppearance();
  ops.bind({
    get active() {
      return active();
    },
    get other() {
      return other();
    },
    panes,
    changed,
  });
  ops.onClipboard = renderStatusbar;

  onBeforeSave(() => {
    settings.panes = [panes[0].state(), panes[1].state()];
    settings.activePane = activeIdx;
  });

  // File index (Everything-style instant search).
  events.indexStatus((s) => {
    indexStatus = s;
    sidebar?.setIndexStatus(s);
    finderStatus(s);
  });
  events.indexUpdated(indexChanged);
  if (settings.useIndex)
    api.indexStart().then((s) => {
      indexStatus = s;
      sidebar.setIndexStatus(s);
    }, (e) => toast(errMsg(e), "error"));

  // Search results stream in from Rust.
  events.searchBatch((b) => panes.forEach((p) => p.addSearchResults(b.id, b.entries)));
  events.searchDone((d) => panes.forEach((p) => p.endSearch(d.id, d.truncated)));

  addEventListener("keydown", onKey);
  // WebView2 (Windows) runs browser shortcuts the page doesn't cancel: print, find, downloads,
  // new window, devtools, caret browsing… Swallow the ones this app doesn't use itself.
  if (!isMac())
    addEventListener("keydown", (e) => {
      if (e.defaultPrevented) return;
      const k = e.code;
      const ctrlOnly = e.ctrlKey && !e.altKey && !e.metaKey;
      const browserKey =
        (ctrlOnly && ["KeyP", "KeyG", "KeyJ", "KeyS", "KeyO", "KeyN", "KeyE", "KeyI", "KeyM"].includes(k)) ||
        (ctrlOnly && e.shiftKey && ["KeyI", "KeyJ", "KeyO", "KeyP", "KeyG", "KeyE", "KeyR", "Delete"].includes(k)) ||
        ["F3", "F5", "F7", "F11", "F12"].includes(e.key) ||
        (e.altKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home"));
      if (browserKey) e.preventDefault();
    });
  addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        wheelZoom(e);
      }
    },
    { passive: false },
  );
  addEventListener("contextmenu", (e) => {
    if (!inField(e.target)) e.preventDefault();
  });
  addEventListener("blur", closeMenu);
  // Pick up changes made outside the app.
  let lastFocus = Date.now();
  addEventListener("focus", () => {
    if (Date.now() - lastFocus > 1500) panes.forEach((p) => p.refresh());
    lastFocus = Date.now();
  });
  addEventListener("beforeunload", saveNow);
  if (FRAMELESS) {
    document.documentElement.classList.add("frameless");
    const win = getCurrentWindow();
    const sync = async () => {
      const m = await win.isMaximized().catch(() => maximized);
      if (m !== maximized) {
        maximized = m;
        renderToolbar();
      }
    };
    win.onResized(sync).catch(() => {});
    sync();
  }
  getCurrentWindow()
    .onCloseRequested(async (event) => {
      saveNow();
      if (ed.dirty) {
        event.preventDefault();
        if (await ed.confirmLeave()) getCurrentWindow().destroy();
      }
    })
    .catch(() => {});
  qv.onEdit = (path) => editFile(path);

  // Restore panes; fall back to home when a saved folder no longer exists.
  await Promise.all(
    panes.map(async (p) => {
      await p.init();
      if (p.tab.error) {
        await p.navigate(plat.home);
      }
    }),
  );
  sidebar.init().then(() => sidebar.follow(active().path));
  renderToolbar();
  renderStatusbar();
  active().focus();
}

start().catch((e) => {
  console.error(e);
  document.body.textContent = "시작하지 못했습니다: " + errMsg(e);
});

