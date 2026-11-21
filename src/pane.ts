// A file panel: tabs, history, sorted/filtered virtual list, TC-style cursor + marks.
import { api, errMsg, type Entry } from "./api";
import { toast } from "./dialogs";
import { dnd, endDrag, isFileDrag, startDrag } from "./dnd";
import { fmtDate, fmtInt, fmtSize, fold, h, highlight, isMac, matchesAll, terms } from "./format";
import { ICONS, fileIcon, kindOf } from "./icons";
import { baseName, crumbs, parentOf, relative, samePath } from "./paths";
import { settings, type PaneState, type SortKey, type TabState } from "./settings";

export interface PaneHost {
  activate(p: Pane): void;
  pathChanged(p: Pane): void;
  openFile(p: Pane, e: Entry): void;
  contextMenu(p: Pane, x: number, y: number, onEntry: boolean): void;
  dropPaths(paths: string[], destDir: string, move: boolean): void;
  isActive(p: Pane): boolean;
  /** Called after every render (cursor / tab / folder may have changed). */
  rendered(p: Pane): void;
}

export interface SearchInfo {
  query: string;
  id: number | null;
  running: boolean;
  truncated: boolean;
  dirsOnly: boolean;
  /** Branch view (Ctrl+B): every file below the folder, flat. */
  branch: boolean;
  /** Instant search on the file index (Everything-style). */
  index?: { scope: string | null; total: number; ms: number };
}

export interface Tab {
  id: number;
  kind: "dir" | "search";
  path: string;
  sortKey: SortKey;
  sortDir: 1 | -1;
  entries: Entry[];
  view: Entry[];
  loaded: boolean;
  cursor: number;
  anchor: number;
  marked: Set<string>;
  history: string[];
  hIndex: number;
  scrollTop: number;
  filter: string;
  error: string | null;
  loading: boolean;
  search?: SearchInfo;
  sizes: Map<string, number>;
  space: { free: number; total: number } | null;
}

let tabSeq = 0;
const collator = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });

function newTab(path: string, sortKey: SortKey = "name", sortDir: 1 | -1 = 1): Tab {
  return {
    id: ++tabSeq,
    kind: "dir",
    path,
    sortKey,
    sortDir,
    entries: [],
    view: [],
    loaded: false,
    cursor: 0,
    anchor: 0,
    marked: new Set(),
    history: [path],
    hIndex: 0,
    scrollTop: 0,
    filter: "",
    error: null,
    loading: false,
    sizes: new Map(),
    space: null,
  };
}

export class Pane {
  readonly el: HTMLElement;
  tabs: Tab[] = [];
  active = 0;
  rowH = 24;

  private tabbar: HTMLElement;
  private pathbar: HTMLElement;
  private crumbsEl: HTMLElement;
  private filterInput: HTMLInputElement;
  private head: HTMLElement;
  private list: HTMLElement;
  private inner: HTMLElement;
  private statusEl: HTMLElement;
  private typeBuf = "";
  private typeTimer = 0;
  private pendingClear: number | null = null;
  private renderQueued = false;

  constructor(
    readonly index: 0 | 1,
    private host: PaneHost,
    state: PaneState,
  ) {
    this.el = h("section", { class: "pane", "data-index": index });
    this.tabbar = h("div", { class: "tabbar" });
    this.crumbsEl = h("div", { class: "crumbs", title: "클릭해서 경로 입력 (Ctrl+L)" });
    this.filterInput = h("input", { class: "pane-filter", type: "text", placeholder: "목록 필터 (Ctrl+F)", spellcheck: "false" });
    const upBtn = h("button", { class: "icon-btn", title: "상위 폴더 (Backspace)", html: ICONS.up });
    upBtn.addEventListener("click", () => this.goUp());
    this.pathbar = h("div", { class: "pathbar" }, upBtn, this.crumbsEl, this.filterInput);
    this.head = h("div", { class: "list-head" });
    this.inner = h("div", { class: "list-inner" });
    this.list = h("div", { class: "list", tabindex: "0" }, this.inner);
    this.statusEl = h("div", { class: "pane-status" });
    this.el.append(this.tabbar, this.pathbar, this.head, this.list, this.statusEl);

    for (const t of state.tabs) this.tabs.push(newTab(t.path, t.sortKey ?? "name", t.sortDir ?? 1));
    this.active = Math.min(Math.max(0, state.active), this.tabs.length - 1);
    this.wire();
  }

  get tab(): Tab {
    return this.tabs[this.active];
  }

  /** Current folder of the active tab (search tabs: the search root). */
  get path(): string {
    return this.tab.path;
  }

  state(): PaneState {
    const tabs: TabState[] = this.tabs.map((t) => ({ path: t.path, sortKey: t.sortKey, sortDir: t.sortDir }));
    return { tabs, active: this.active };
  }

  // ---------------------------------------------------------------- wiring
  private wire() {
    this.el.addEventListener("mousedown", () => this.host.activate(this), true);
    this.list.addEventListener("scroll", () => {
      this.tab.scrollTop = this.list.scrollTop;
      this.queueRender();
    });
    new ResizeObserver(() => this.queueRender()).observe(this.list);

    this.crumbsEl.addEventListener("click", (e) => {
      if (e.target === this.crumbsEl) this.editPath();
    });

    this.filterInput.addEventListener("input", () => {
      this.tab.filter = this.filterInput.value;
      this.rebuild(this.tab);
      this.tab.cursor = Math.min(this.tab.cursor, Math.max(0, this.tab.view.length - 1));
      this.render();
    });
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.setFilter("");
        this.focus();
      } else if (e.key === "ArrowDown" || e.key === "Enter") {
        e.preventDefault();
        this.focus();
        if (e.key === "Enter" && this.tab.view.length) this.moveCursor(this.firstRealIndex());
      }
      e.stopPropagation();
    });

    this.list.addEventListener("mousedown", (e) => this.onMouseDown(e));
    this.list.addEventListener("click", (e) => {
      const i = this.rowIndex(e);
      if (i !== null && this.pendingClear === i) {
        this.tab.marked.clear();
        this.tab.cursor = i;
        this.tab.anchor = i;
        this.render();
      }
      this.pendingClear = null;
    });
    this.list.addEventListener("dblclick", (e) => {
      const i = this.rowIndex(e);
      if (i !== null) {
        this.tab.cursor = i;
        this.enter();
      }
    });
    this.list.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const i = this.rowIndex(e);
      const t = this.tab;
      if (i !== null) {
        const en = t.view[i];
        if (!t.marked.has(en.path)) t.marked.clear();
        t.cursor = i;
        this.render();
      }
      this.host.contextMenu(this, e.clientX, e.clientY, i !== null && !t.view[i]?.isParent);
    });
    this.el.addEventListener("mouseup", (e) => {
      if (e.button === 3) this.back();
      if (e.button === 4) this.forward();
    });

    // drag & drop
    this.list.addEventListener("dragstart", (e) => {
      const i = this.rowIndex(e);
      if (i === null || this.tab.view[i].isParent) {
        e.preventDefault();
        return;
      }
      this.pendingClear = null;
      const t = this.tab;
      const en = t.view[i];
      const paths = t.marked.has(en.path) ? [...t.marked] : [en.path];
      startDrag(e, paths, t.kind === "dir" ? t.path : "");
    });
    this.list.addEventListener("dragend", endDrag);
    this.list.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      const dest = this.dropDest(e);
      document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
      if (!dest) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = e.shiftKey ? "move" : "copy";
      (dest.row ?? this.list).classList.add("drop-target");
    });
    this.list.addEventListener("dragleave", (e) => {
      if (!this.list.contains(e.relatedTarget as Node)) this.list.classList.remove("drop-target");
    });
    this.list.addEventListener("drop", (e) => {
      const dest = this.dropDest(e);
      const paths = [...dnd.paths];
      endDrag();
      if (!dest || !paths.length) return;
      e.preventDefault();
      this.host.activate(this);
      this.host.dropPaths(paths, dest.path, e.shiftKey);
    });
  }

  private dropDest(e: DragEvent): { path: string; row: HTMLElement | null } | null {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
    const t = this.tab;
    if (row) {
      const en = t.view[Number(row.dataset.i)];
      if (en?.isDir && !dnd.paths.some((p) => samePath(p, en.path))) return { path: en.path, row };
    }
    if (t.kind !== "dir") return null;
    if (dnd.from && samePath(dnd.from, t.path)) return null;
    return { path: t.path, row: null };
  }

  private rowIndex(e: Event): number | null {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".row");
    return row ? Number(row.dataset.i) : null;
  }

  private onMouseDown(e: MouseEvent) {
    if (e.button !== 0) return;
    const i = this.rowIndex(e);
    if (i === null) return;
    const t = this.tab;
    const en = t.view[i];
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    if (e.shiftKey) {
      this.markRange(t.anchor, i);
      t.cursor = i;
    } else if (mod) {
      if (!t.marked.size && t.view[t.cursor] && t.cursor !== i && !t.view[t.cursor].isParent) t.marked.add(t.view[t.cursor].path);
      if (!en.isParent) {
        if (t.marked.has(en.path)) t.marked.delete(en.path);
        else t.marked.add(en.path);
      }
      t.cursor = i;
      t.anchor = i;
    } else if (t.marked.has(en.path)) {
      // Might be the start of a multi-item drag: clear on click instead.
      this.pendingClear = i;
      t.cursor = i;
    } else {
      t.marked.clear();
      t.cursor = i;
      t.anchor = i;
    }
    this.render();
  }

  // ---------------------------------------------------------------- tabs
  addTab(path = this.path, activate = true) {
    const t = newTab(path, this.tab?.sortKey, this.tab?.sortDir);
    this.tabs.splice(this.active + 1, 0, t);
    if (activate) this.selectTab(this.active + 1);
    else this.render();
    return t;
  }

  closeTab(i = this.active) {
    if (this.tabs.length <= 1) return;
    const t = this.tabs[i];
    if (t.search?.running && t.search.id) api.cancelJob(t.search.id);
    this.tabs.splice(i, 1);
    if (this.active >= this.tabs.length || i < this.active) this.active = Math.max(0, this.active - 1);
    this.selectTab(this.active);
  }

  selectTab(i: number) {
    this.active = (i + this.tabs.length) % this.tabs.length;
    if (!this.tab.loaded && this.tab.kind === "dir") this.load(this.tab);
    this.render();
    this.list.scrollTop = this.tab.scrollTop;
    this.host.pathChanged(this);
  }

  // ---------------------------------------------------------------- loading
  async init() {
    await this.load(this.tab);
    this.host.pathChanged(this);
  }

  /** (Re)load a dir tab. `keep` restores cursor/marks by path. */
  async load(t: Tab, keep?: { cursor?: string; marked?: Set<string>; select?: string[] }) {
    if (t.kind !== "dir") return;
    const want = t.path;
    t.loading = true;
    let entries: Entry[] = [];
    let error: string | null = null;
    try {
      entries = await api.listDir(want, settings.showHidden);
    } catch (e) {
      error = errMsg(e);
    }
    // A newer navigation superseded this listing.
    if (t.path !== want || t.kind !== "dir") return;
    t.entries = entries;
    t.error = error;
    t.loading = false;
    t.loaded = true;
    this.rebuild(t);
    if (keep?.select?.length) {
      t.marked = new Set(keep.select.filter((p) => t.view.some((v) => samePath(v.path, p))));
      const first = t.view.findIndex((v) => samePath(v.path, keep.select![0]));
      t.cursor = first >= 0 ? first : 0;
      if (t.marked.size <= 1) t.marked.clear();
    } else if (keep) {
      if (keep.marked) t.marked = new Set([...keep.marked].filter((p) => t.view.some((v) => v.path === p)));
      const idx = keep.cursor ? t.view.findIndex((v) => v.path === keep.cursor) : -1;
      t.cursor = idx >= 0 ? idx : Math.min(t.cursor, Math.max(0, t.view.length - 1));
    }
    if (t === this.tab) {
      this.render();
      this.ensureVisible();
      this.loadSpace(t);
    }
  }

  private async loadSpace(t: Tab) {
    try {
      t.space = await api.diskSpace(t.path);
      if (t === this.tab) this.renderStatus();
    } catch {
      t.space = null;
    }
  }

  async navigate(path: string, opts: { select?: string | null; push?: boolean } = {}) {
    const t = this.tab;
    if (t.search?.running && t.search.id) api.cancelJob(t.search.id);
    const prev = t.kind === "dir" ? t.path : null;
    t.kind = "dir";
    t.search = undefined;
    t.path = path;
    t.filter = "";
    t.marked.clear();
    t.sizes.clear();
    t.cursor = 0;
    t.scrollTop = 0;
    this.list.scrollTop = 0;
    if (opts.push !== false) {
      t.history = t.history.slice(0, t.hIndex + 1);
      if (!t.history.length || !samePath(t.history[t.history.length - 1], path)) t.history.push(path);
      if (t.history.length > 100) t.history.shift();
      t.hIndex = t.history.length - 1;
    }
    await this.load(t);
    // Coming up from a child: put the cursor on it.
    const sel = opts.select ?? (prev && parentOf(prev) && samePath(parentOf(prev)!, path) ? prev : null);
    if (sel) {
      const i = t.view.findIndex((v) => samePath(v.path, sel));
      if (i >= 0) {
        t.cursor = i;
        this.render();
        this.ensureVisible(true);
      }
    }
    this.host.pathChanged(this);
  }

  refresh() {
    const t = this.tab;
    if (t.kind === "search") return;
    return this.load(t, { cursor: t.view[t.cursor]?.path, marked: new Set(t.marked) });
  }

  /** Refresh tabs that show `dir` (or every dir tab when omitted). */
  refreshIfShowing(dir?: string, select?: string[]) {
    for (const t of this.tabs) {
      if (t.kind !== "dir" || !t.loaded) continue;
      if (dir && !samePath(t.path, dir)) continue;
      if (t === this.tab) this.load(t, select ? { select } : { cursor: t.view[t.cursor]?.path, marked: new Set(t.marked) });
      else t.loaded = false;
    }
  }

  goUp() {
    const t = this.tab;
    if (t.kind === "search") {
      this.navigate(t.path);
      return;
    }
    const p = parentOf(t.path);
    if (p) this.navigate(p);
  }

  back() {
    const t = this.tab;
    if (t.kind === "search") return this.navigate(t.path);
    if (t.hIndex > 0) {
      t.hIndex--;
      this.navigate(t.history[t.hIndex], { push: false });
    }
  }

  forward() {
    const t = this.tab;
    if (t.hIndex < t.history.length - 1) {
      t.hIndex++;
      this.navigate(t.history[t.hIndex], { push: false });
    }
  }

  // ---------------------------------------------------------------- search tab
  beginSearch(root: string, query: string, dirsOnly: boolean, id: number, branch = false) {
    const t = this.tab;
    if (t.search?.running && t.search.id) api.cancelJob(t.search.id);
    t.kind = "search";
    t.path = root;
    t.search = { query, id, running: true, truncated: false, dirsOnly, branch };
    t.entries = [];
    t.filter = "";
    t.marked.clear();
    t.cursor = 0;
    t.scrollTop = 0;
    t.error = null;
    t.loaded = true;
    this.list.scrollTop = 0;
    this.rebuild(t);
    this.render();
    this.host.pathChanged(this);
  }

  /** Results of an index search (replaces the list; keeps the cursor item when the query is refined). */
  showIndexResults(query: string, root: string, scope: string | null, entries: Entry[], total: number, ms: number) {
    let t = this.tab;
    if (!t.search?.index) {
      if (t.search?.running && t.search.id) api.cancelJob(t.search.id);
      // Keep the folder tab; results go to a search tab next to it.
      if (t.kind === "dir") {
        t = this.addTab(root, false);
        this.active = this.tabs.indexOf(t);
      }
      t.kind = "search";
      t.marked.clear();
      t.filter = "";
    }
    const cur = t.view[t.cursor]?.path;
    const sameQuery = t.search?.query === query;
    t.path = root;
    t.search = { query, id: null, running: false, truncated: total > entries.length, dirsOnly: false, branch: false, index: { scope, total, ms } };
    t.entries = entries;
    t.error = null;
    t.loaded = true;
    this.rebuild(t);
    const i = cur ? t.view.findIndex((v) => v.path === cur) : -1;
    t.cursor = sameQuery && i >= 0 ? i : 0;
    if (!sameQuery) {
      t.scrollTop = 0;
      this.list.scrollTop = 0;
    }
    this.render();
  }

  findSearchTab(id: number): Tab | undefined {
    return this.tabs.find((t) => t.search?.id === id);
  }

  addSearchResults(id: number, entries: Entry[]) {
    const t = this.findSearchTab(id);
    if (!t) return;
    t.entries.push(...entries);
    // Results arrive in many batches: re-sort at most once per frame, keeping the cursor item.
    if (this.rebuildQueued.has(t)) return;
    this.rebuildQueued.add(t);
    requestAnimationFrame(() => {
      this.rebuildQueued.delete(t);
      const cur = t.view[t.cursor]?.path;
      this.rebuild(t);
      if (cur) {
        const i = t.view.findIndex((v) => v.path === cur);
        if (i >= 0) t.cursor = i;
      }
      if (t === this.tab) this.queueRender();
    });
  }

  private rebuildQueued = new Set<Tab>();

  endSearch(id: number, truncated: boolean) {
    const t = this.findSearchTab(id);
    if (!t?.search) return;
    t.search.running = false;
    t.search.truncated = truncated;
    if (t === this.tab) this.render();
  }

  cancelSearch() {
    const s = this.tab.search;
    if (s?.running && s.id) api.cancelJob(s.id);
  }

  // ---------------------------------------------------------------- view
  rebuild(t: Tab) {
    const ts = terms(t.filter);
    let list = ts.length ? t.entries.filter((e) => matchesAll(e.name, ts)) : t.entries.slice();
    const k = t.sortKey;
    const d = t.sortDir;
    const sizeOf = (e: Entry) => (e.isDir ? t.sizes.get(e.path) ?? -1 : e.size);
    list.sort((a, b) => {
      if (settings.dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r = 0;
      if (k === "ext") r = collator.compare(a.ext, b.ext);
      else if (k === "size") r = sizeOf(a) - sizeOf(b);
      else if (k === "modified") r = (a.modified ?? 0) - (b.modified ?? 0);
      if (r === 0) r = collator.compare(a.name, b.name);
      return r * d;
    });
    if (t.kind === "dir") {
      const p = parentOf(t.path);
      if (p) list = [{ name: "..", path: p, isDir: true, isSymlink: false, isHidden: false, size: 0, modified: null, ext: "", readonly: false, isParent: true }, ...list];
    }
    t.view = list;
  }

  sortBy(key: SortKey) {
    const t = this.tab;
    const cur = t.view[t.cursor]?.path;
    if (t.sortKey === key) t.sortDir = t.sortDir === 1 ? -1 : 1;
    else {
      t.sortKey = key;
      t.sortDir = key === "name" || key === "ext" ? 1 : -1;
    }
    this.rebuild(t);
    const i = t.view.findIndex((v) => v.path === cur);
    if (i >= 0) t.cursor = i;
    this.render();
    this.ensureVisible();
    this.host.pathChanged(this);
  }

  setFilter(q: string) {
    this.tab.filter = q;
    this.filterInput.value = q;
    this.rebuild(this.tab);
    this.tab.cursor = Math.min(this.tab.cursor, Math.max(0, this.tab.view.length - 1));
    this.render();
  }

  focusFilter() {
    this.filterInput.focus();
    this.filterInput.select();
  }

  focus() {
    this.list.focus({ preventScroll: true });
  }

  hasFocus() {
    return this.el.contains(document.activeElement);
  }

  // ---------------------------------------------------------------- selection
  /** Marked entries, or the cursor entry when nothing is marked. Never includes "..". */
  selection(): Entry[] {
    const t = this.tab;
    if (t.marked.size) return t.view.filter((e) => t.marked.has(e.path));
    const e = t.view[t.cursor];
    return e && !e.isParent ? [e] : [];
  }

  cursorEntry(): Entry | undefined {
    return this.tab.view[this.tab.cursor];
  }

  private firstRealIndex() {
    return this.tab.view[0]?.isParent && this.tab.view.length > 1 ? 1 : 0;
  }

  private markRange(a: number, b: number) {
    const t = this.tab;
    const [lo, hi] = a < b ? [a, b] : [b, a];
    t.marked.clear();
    for (let i = lo; i <= hi; i++) if (t.view[i] && !t.view[i].isParent) t.marked.add(t.view[i].path);
  }

  moveCursor(i: number, extend = false) {
    const t = this.tab;
    if (!t.view.length) return;
    const n = Math.max(0, Math.min(t.view.length - 1, i));
    if (extend) this.markRange(t.anchor, n);
    else t.anchor = n;
    t.cursor = n;
    this.render();
    this.ensureVisible();
  }

  toggleMark(advance: boolean) {
    const t = this.tab;
    const e = t.view[t.cursor];
    if (e && !e.isParent) {
      if (t.marked.has(e.path)) t.marked.delete(e.path);
      else t.marked.add(e.path);
    }
    if (advance) this.moveCursor(t.cursor + 1);
    else this.render();
  }

  markAll() {
    const t = this.tab;
    t.marked = new Set(t.view.filter((e) => !e.isParent).map((e) => e.path));
    this.render();
  }

  clearMarks() {
    this.tab.marked.clear();
    this.render();
  }

  /** Mark by wildcard/terms ("+" in TC). */
  markMatching(pattern: string, on: boolean) {
    const t = this.tab;
    const re = new RegExp("^" + pattern.trim().split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("") + "$", "i");
    for (const e of t.view) if (!e.isParent && re.test(e.name)) on ? t.marked.add(e.path) : t.marked.delete(e.path);
    this.render();
  }

  selectPaths(paths: string[]) {
    const t = this.tab;
    const set = paths.filter((p) => t.view.some((v) => samePath(v.path, p)));
    if (!set.length) return;
    t.marked = set.length > 1 ? new Set(set) : new Set();
    t.cursor = t.view.findIndex((v) => samePath(v.path, set[0]));
    this.render();
    this.ensureVisible(true);
  }

  async calcSize(e: Entry) {
    if (!e.isDir || e.isParent) return;
    try {
      const s = await api.dirSize(e.path);
      this.tab.sizes.set(e.path, s.bytes);
      this.render();
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- actions
  enter() {
    const e = this.cursorEntry();
    if (!e) return;
    if (e.isParent) this.goUp();
    else if (e.isDir) this.navigate(e.path);
    else this.host.openFile(this, e);
  }

  /** Jump to the item whose name starts with the typed text. */
  typeAhead(ch: string) {
    clearTimeout(this.typeTimer);
    this.typeBuf = fold(this.typeBuf + ch);
    this.typeTimer = window.setTimeout(() => {
      this.typeBuf = "";
      this.renderStatus();
    }, 900);
    const v = this.tab.view;
    let i = v.findIndex((e) => !e.isParent && fold(e.name).startsWith(this.typeBuf));
    if (i < 0) i = v.findIndex((e) => !e.isParent && fold(e.name).includes(this.typeBuf));
    if (i >= 0) this.moveCursor(i);
    this.renderStatus();
  }

  pageSize() {
    return Math.max(1, Math.floor(this.list.clientHeight / this.rowH) - 1);
  }

  /** Navigation keys. Returns true when handled. */
  handleKey(e: KeyboardEvent): boolean {
    const t = this.tab;
    const mod = isMac() ? e.metaKey : e.ctrlKey;
    switch (e.key) {
      case "ArrowDown":
        if (isMac() && e.metaKey) this.enter();
        else this.moveCursor(t.cursor + 1, e.shiftKey);
        return true;
      case "ArrowUp":
        if (isMac() && e.metaKey) this.goUp();
        else if (e.altKey) this.goUp();
        else this.moveCursor(t.cursor - 1, e.shiftKey);
        return true;
      case "PageDown":
        this.moveCursor(t.cursor + this.pageSize(), e.shiftKey);
        return true;
      case "PageUp":
        this.moveCursor(t.cursor - this.pageSize(), e.shiftKey);
        return true;
      case "Home":
        this.moveCursor(0, e.shiftKey);
        return true;
      case "End":
        this.moveCursor(t.view.length - 1, e.shiftKey);
        return true;
      case "ArrowLeft":
        if (e.altKey || (isMac() && e.metaKey)) this.back();
        else return false;
        return true;
      case "ArrowRight":
        if (e.altKey || (isMac() && e.metaKey)) this.forward();
        else return false;
        return true;
      case "Enter":
        if (e.altKey || mod) return false;
        this.enter();
        return true;
      case "Backspace":
        if (mod) return false;
        if (this.typeBuf) {
          this.typeBuf = this.typeBuf.slice(0, -1);
          this.renderStatus();
        } else this.goUp();
        return true;
      case "Insert":
        this.toggleMark(true);
        return true;
      case " ":
        if (this.typeBuf) {
          this.typeAhead(" ");
          return true;
        }
        {
          const en = this.cursorEntry();
          if (en?.isDir) this.calcSize(en);
          this.toggleMark(true);
        }
        return true;
      case "Escape":
        if (t.search?.running) this.cancelSearch();
        else if (t.filter) this.setFilter("");
        else this.clearMarks();
        return true;
    }
    if (mod && !e.shiftKey && !e.altKey && (e.code === "KeyA" || e.key.toLowerCase() === "a")) {
      this.markAll();
      return true;
    }
    if (e.key === "+" && !mod && !e.altKey && !this.typeBuf) return false;
    if (e.key.length === 1 && !mod && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      this.typeAhead(e.key);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- path editing
  editPath() {
    const t = this.tab;
    const input = h("input", { class: "path-input", type: "text", spellcheck: "false" });
    input.value = t.path;
    this.crumbsEl.replaceChildren(input);
    this.crumbsEl.classList.add("editing");
    input.focus();
    input.select();
    let done = false;
    const finish = async (go: boolean) => {
      if (done) return;
      done = true;
      this.crumbsEl.classList.remove("editing");
      if (go && input.value.trim() && input.value !== t.path) {
        try {
          const r = await api.resolvePath(input.value, t.path);
          await this.navigate(r.dir, { select: r.select });
        } catch (err) {
          toast(errMsg(err), "error");
          this.renderPath();
        }
      } else this.renderPath();
      this.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.isComposing) finish(true);
      if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(false));
  }

  // ---------------------------------------------------------------- rendering
  queueRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.renderList();
      this.renderStatus();
    });
  }

  render() {
    this.el.classList.toggle("active", this.host.isActive(this));
    this.el.classList.toggle("searching", this.tab.kind === "search");
    this.renderTabs();
    this.renderPath();
    this.renderHead();
    this.renderList();
    this.renderStatus();
    if (this.filterInput.value !== this.tab.filter) this.filterInput.value = this.tab.filter;
    this.filterInput.classList.toggle("has-value", !!this.tab.filter);
    this.host.rendered(this);
  }

  private renderTabs() {
    this.tabbar.replaceChildren();
    this.tabs.forEach((t, i) => {
      const label = t.search?.branch ? `펼침: ${baseName(t.path) || t.path}` : t.kind === "search" ? `검색: ${t.search?.query || "*"}` : baseName(t.path) || t.path;
      const close = h("button", { class: "tab-close", title: "탭 닫기 (Ctrl+W)", html: ICONS.close });
      const el = h(
        "div",
        { class: "tab" + (i === this.active ? " active" : "") + (t.kind === "search" ? " search" : ""), title: t.path },
        h("span", { class: "tab-ic", html: t.search?.branch ? ICONS.branch : t.kind === "search" ? ICONS.search : ICONS.folder }),
        h("span", { class: "tab-label" }, label),
        this.tabs.length > 1 ? close : null,
      );
      el.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          this.closeTab(i);
        } else if (e.button === 0 && !(e.target as HTMLElement).closest(".tab-close")) this.selectTab(i);
      });
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeTab(i);
      });
      // Dropping files onto a tab copies into that tab's folder.
      el.addEventListener("dragover", (e) => {
        if (!isFileDrag(e) || t.kind !== "dir" || (dnd.from && samePath(dnd.from, t.path))) return;
        e.preventDefault();
        el.classList.add("drop-target");
      });
      el.addEventListener("dragleave", () => el.classList.remove("drop-target"));
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        const paths = [...dnd.paths];
        endDrag();
        if (paths.length) this.host.dropPaths(paths, t.path, e.shiftKey);
      });
      this.tabbar.append(el);
    });
    const add = h("button", { class: "tab-add", title: "새 탭 (Ctrl+T)", html: ICONS.plus });
    add.addEventListener("click", () => this.addTab());
    this.tabbar.append(add);
    this.tabbar.ondblclick = (e) => {
      if (e.target === this.tabbar) this.addTab();
    };
  }

  renderPath() {
    if (this.crumbsEl.classList.contains("editing")) return;
    const t = this.tab;
    this.crumbsEl.replaceChildren();
    const cs = crumbs(t.path);
    cs.forEach((c, i) => {
      const b = h("button", { class: "crumb" + (i === cs.length - 1 ? " last" : "") }, c.label);
      b.addEventListener("click", () => this.navigate(c.path));
      b.addEventListener("dragover", (e) => {
        if (!isFileDrag(e) || samePath(dnd.from, c.path)) return;
        e.preventDefault();
        b.classList.add("drop-target");
      });
      b.addEventListener("dragleave", () => b.classList.remove("drop-target"));
      b.addEventListener("drop", (e) => {
        e.preventDefault();
        const paths = [...dnd.paths];
        endDrag();
        if (paths.length) this.host.dropPaths(paths, c.path, e.shiftKey);
      });
      if (i > 0) this.crumbsEl.append(h("span", { class: "crumb-sep", html: ICONS.chevron }));
      this.crumbsEl.append(b);
    });
    if (t.kind === "search") {
      const s = t.search;
      const text = s?.branch ? "아래 모든 파일 (Ctrl+B로 돌아가기)" : s?.index ? (s.index.scope ? `아래 색인에서 "${s.query}"` : `전체 색인에서 "${s.query}"`) : `에서 "${s?.query}" 검색`;
      if (s?.index && !s.index.scope) this.crumbsEl.replaceChildren();
      this.crumbsEl.append(h("span", { class: "crumb-search" }, text));
    }
  }

  private renderHead() {
    const t = this.tab;
    const col = (key: SortKey | null, label: string, cls: string) => {
      const arrow = key && t.sortKey === key ? (t.sortDir === 1 ? " ▲" : " ▼") : "";
      const el = h("div", { class: "col " + cls + (key && t.sortKey === key ? " sorted" : "") }, label + arrow);
      if (key) el.addEventListener("click", () => this.sortBy(key));
      return el;
    };
    this.head.replaceChildren(
      col("name", "이름", "c-name"),
      t.kind === "search" ? col(null, "위치", "c-ext") : col("ext", "확장자", "c-ext"),
      col("size", "크기", "c-size"),
      col("modified", "수정한 날짜", "c-date"),
    );
  }

  /** Rendered rows by view index. Rows are reused so selection changes only touch classes —
   * replacing the element under the mouse would break dblclick, click and drag. */
  private rowEls = new Map<number, { el: HTMLElement; sig: string }>();
  private msgEl: HTMLElement | null = null;

  renderList() {
    const t = this.tab;
    const rowH = this.rowH;
    const n = t.view.length;
    this.inner.style.height = n * rowH + "px";
    const top = this.list.scrollTop;
    const height = this.list.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / rowH) - 4);
    const last = Math.min(n, Math.ceil((top + height) / rowH) + 4);
    const active = this.host.isActive(this);
    const ts = terms(t.filter);
    const hl = ts.length ? ts : t.kind === "search" ? terms(t.search?.query ?? "").filter((x) => !/[*?]/.test(x)) : [];

    const msg = t.error ?? (!n && t.loaded ? (t.kind === "search" ? (t.search?.running ? (t.search.branch ? "펼치는 중…" : "검색 중…") : t.search?.branch ? "하위에 파일이 없습니다" : "결과 없음") : t.filter ? "필터와 일치하는 항목 없음" : "빈 폴더") : null);
    if (msg) {
      if (!this.msgEl) {
        this.msgEl = h("div", { class: "list-msg" });
        this.inner.append(this.msgEl);
      }
      this.msgEl.className = "list-msg" + (t.error ? " error" : "");
      this.msgEl.textContent = msg;
    } else if (this.msgEl) {
      this.msgEl.remove();
      this.msgEl = null;
    }

    for (const [i, r] of this.rowEls) {
      if (i < first || i >= last) {
        r.el.remove();
        this.rowEls.delete(i);
      }
    }
    for (let i = first; i < last; i++) {
      const e = t.view[i];
      const cls = ["row"];
      if (i === t.cursor) cls.push(active ? "cursor" : "cursor-inactive");
      if (t.marked.has(e.path)) cls.push("marked");
      if (e.isHidden) cls.push("hidden");
      if (e.isDir) cls.push("dir");
      else if (settings.colorByType) cls.push("kd-" + kindOf(e.ext));
      if (i % 2) cls.push("alt");
      const className = cls.join(" ");
      const sizeText = e.isParent ? "" : e.isDir ? (t.sizes.has(e.path) ? fmtSize(t.sizes.get(e.path)!) : "<DIR>") : fmtSize(e.size);
      const sig = [t.id, t.kind, e.path, e.name, sizeText, e.modified, rowH, hl.join("\u0001")].join("\u0000");
      const old = this.rowEls.get(i);
      if (old && old.sig === sig) {
        if (old.el.className !== className) old.el.className = className;
        continue;
      }
      const name = h("span", { class: "name-text" });
      if (e.isParent) name.textContent = "..";
      else highlight(name, e.name, hl);
      const icon = e.isParent ? ICONS.folderUp : e.isDir ? ICONS.folder : fileIcon(e.ext);
      const second = t.kind === "search" ? relative(parentOf(e.path) ?? "", t.path) || "." : e.isDir ? "" : e.ext;
      const row = h(
        "div",
        { class: className, "data-i": i, draggable: e.isParent ? undefined : "true", style: `top:${i * rowH}px;height:${rowH}px` },
        h("span", { class: "c-name" }, h("span", { class: "f-ic" + (e.isDir ? " folder" : " kd-" + kindOf(e.ext)), html: icon }), name, e.isSymlink ? h("span", { class: "link-ic", html: ICONS.link }) : null),
        h("span", { class: "c-ext", title: t.kind === "search" ? second : undefined }, second),
        h("span", { class: "c-size" + (e.isDir ? " dir" : "") }, sizeText),
        h("span", { class: "c-date" }, fmtDate(e.modified)),
      );
      if (old) old.el.replaceWith(row);
      else this.inner.append(row);
      this.rowEls.set(i, { el: row, sig });
    }
  }

  ensureVisible(center = false) {
    const t = this.tab;
    const y = t.cursor * this.rowH;
    const hgt = this.list.clientHeight;
    if (center && (y < this.list.scrollTop || y + this.rowH > this.list.scrollTop + hgt)) {
      this.list.scrollTop = y - hgt / 2;
    } else if (y < this.list.scrollTop) this.list.scrollTop = y;
    else if (y + this.rowH > this.list.scrollTop + hgt) this.list.scrollTop = y + this.rowH - hgt;
  }

  renderStatus() {
    const t = this.tab;
    const real = t.view.filter((e) => !e.isParent);
    const dirs = real.filter((e) => e.isDir).length;
    const files = real.length - dirs;
    const parts: string[] = [];
    if (t.kind === "search") {
      if (t.search?.index) {
        const ix = t.search.index;
        parts.push(`일치 ${fmtInt(ix.total)}개${ix.total > t.entries.length ? ` (상위 ${fmtInt(t.entries.length)}개 표시)` : ""} · ${ix.ms < 1 ? "<1" : Math.round(ix.ms)}ms`);
      }
      const what = t.search?.branch ? "하위 파일" : "검색 결과";
      if (!t.search?.index) parts.push(t.search?.running ? `${t.search.branch ? "펼치는 중" : "검색 중"}… ${fmtInt(t.entries.length)}개` : `${what} ${fmtInt(t.entries.length)}개${t.search?.truncated ? " (최대치, 일부만 표시)" : ""}`);
    } else {
      parts.push(`폴더 ${fmtInt(dirs)} · 파일 ${fmtInt(files)}`);
    }
    if (t.filter) parts.push(`필터 "${t.filter}" ${fmtInt(real.length)}/${fmtInt(t.entries.length)}`);
    if (t.marked.size) {
      const sel = t.view.filter((e) => t.marked.has(e.path));
      const bytes = sel.reduce((s, e) => s + (e.isDir ? t.sizes.get(e.path) ?? 0 : e.size), 0);
      parts.push(`선택 ${fmtInt(sel.length)}개 (${fmtSize(bytes)})`);
    }
    const left = h("span", { class: "ps-left" }, parts.join("   ·   "));
    const right = h("span", { class: "ps-right" });
    if (this.typeBuf) right.append(h("span", { class: "typeahead" }, `찾기: ${this.typeBuf}`));
    else if (t.space && t.kind === "dir") right.textContent = `여유 ${fmtSize(t.space.free)} / ${fmtSize(t.space.total)}`;
    if (t.search?.running) {
      const stop = h("button", { class: "link-btn" }, "중지");
      stop.addEventListener("click", () => this.cancelSearch());
      right.append(stop);
    }
    this.statusEl.replaceChildren(left, right);
  }
}
