// Left sidebar: filter / search box, favorites, places and the lazy folder tree.
import { api, errMsg, type IndexStatus, type Place } from "./api";
import { closeMenu, menu, prompt, toast } from "./dialogs";
import { dnd, endDrag, isFileDrag, startDrag } from "./dnd";
import { h, highlight, isMac, matchesAll, terms } from "./format";
import { ICONS, placeIcon } from "./icons";
import { baseName, isInside, parentOf, samePath } from "./paths";
import { saveSoon, settings } from "./settings";

export interface SidebarHost {
  navigate(path: string, where?: "active" | "tab" | "other"): void;
  activePath(): string;
  runSearch(query: string, dirsOnly: boolean): void;
  dropPaths(paths: string[], dest: string, move: boolean): void;
  focusPane(): void;
  /** Folder size analysis of `path` (TreeSize-style). */
  analyze(path: string): void;
  /** Search-as-you-type on the file index. Resolves false when the index isn't usable yet. */
  instantSearch(query: string, dirsOnly: boolean): Promise<boolean>;
  rebuildIndex(): void;
}

interface Node {
  name: string;
  path: string;
  hasChildren: boolean;
  children: Node[] | null;
  expanded: boolean;
  loading: boolean;
  parent: Node | null;
  label?: string;
  kind?: string;
}

interface Row {
  key: string;
  path: string;
  el: HTMLElement;
  node?: Node;
}

const FAV_TYPE = "application/x-filetree-fav";

export class Sidebar {
  readonly el: HTMLElement;
  private input: HTMLInputElement;
  private chips: HTMLElement;
  private scopeEl: HTMLElement;
  private body: HTMLElement;
  private places: Place[] = [];
  private roots: Node[] = [];
  private rows: Row[] = [];
  private cursorKey: string | null = null;
  private currentPath = "";
  private filter = "";
  private followSeq = 0;
  private index: IndexStatus | null = null;
  private typeTimer = 0;

  constructor(private host: SidebarHost) {
    this.input = h("input", { class: "sb-input", type: "text", spellcheck: "false", autocomplete: "off" });
    this.chips = h("div", { class: "sb-chips" });
    this.scopeEl = h("div", { class: "sb-scope" });
    const searchBox = h("div", { class: "sb-search" }, this.chips, h("div", { class: "sb-input-wrap" }, h("span", { class: "sb-input-ic", html: ICONS.search }), this.input), this.scopeEl);
    this.body = h("div", { class: "sb-body", tabindex: "0" });
    this.el = h("aside", { class: "sidebar" }, searchBox, this.body);
    this.wire();
    this.renderChips();
  }

  async init() {
    try {
      const [places, roots] = await api.places();
      this.places = places;
      this.roots = roots.map((r) => ({ name: r.label, label: r.label, path: r.path, kind: r.kind, hasChildren: true, children: null, expanded: false, loading: false, parent: null }));
    } catch (e) {
      toast(errMsg(e), "error");
    }
    this.render();
  }

  // ---------------------------------------------------------------- input
  private wire() {
    this.input.addEventListener("input", () => {
      this.filter = this.input.value;
      if (settings.searchMode === "tree") {
        this.cursorKey = null;
        this.render();
        const first = this.firstMatch();
        if (first) this.setCursor(first.key, false);
      } else {
        // Everything-style: results update while typing.
        clearTimeout(this.typeTimer);
        this.typeTimer = window.setTimeout(() => this.host.instantSearch(this.input.value, settings.searchDirsOnly), 60);
      }
    });
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      const mod = isMac() ? e.metaKey : e.ctrlKey;
      if (e.key === "Escape") {
        e.preventDefault();
        if (this.input.value) {
          this.input.value = "";
          this.filter = "";
          this.render();
        } else this.host.focusPane();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.body.focus();
        if (!this.cursorKey || !this.rows.some((r) => r.key === this.cursorKey)) {
          const r = this.firstMatch() ?? this.rows[0];
          if (r) this.setCursor(r.key);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        const q = this.input.value.trim();
        if (settings.searchMode === "files") {
          clearTimeout(this.typeTimer);
          this.host.instantSearch(this.input.value, settings.searchDirsOnly).then((ok) => {
            if (!ok) this.host.runSearch(q, settings.searchDirsOnly); // index not ready: walk the folder
            this.host.focusPane();
          });
        } else if (mod) {
          if (q) this.host.runSearch(q, true);
        } else {
          const r = this.rows.find((x) => x.key === this.cursorKey) ?? this.firstMatch();
          if (r) this.host.navigate(r.path);
        }
      } else if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        this.setMode(settings.searchMode === "tree" ? "files" : "tree");
      }
    });

    this.body.addEventListener("keydown", (e) => {
      if (this.handleKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
  }

  setMode(m: "tree" | "files") {
    settings.searchMode = m;
    saveSoon();
    this.renderChips();
    this.render();
  }

  focusInput(mode?: "tree" | "files") {
    if (mode && mode !== settings.searchMode) this.setMode(mode);
    this.input.focus();
    this.input.select();
  }

  private renderChips() {
    const chip = (m: "tree" | "files", label: string, icon: string) => {
      const b = h("button", { class: "chip" + (settings.searchMode === m ? " on" : ""), html: icon + `<span>${label}</span>` });
      b.addEventListener("click", () => {
        this.setMode(m);
        this.input.focus();
      });
      return b;
    };
    this.chips.replaceChildren(chip("tree", "트리 필터", ICONS.filter), chip("files", "파일 검색", ICONS.search));
    this.input.placeholder = settings.searchMode === "tree" ? "폴더·즐겨찾기 거르기 (Ctrl+K)" : "입력하는 즉시 검색 · *.pdf  ext:docx  !temp  size:>10mb";
    this.renderScope();
  }

  private renderScope() {
    this.scopeEl.replaceChildren();
    if (settings.searchMode === "files") {
      const rerun = () => {
        if (this.input.value.trim()) this.host.instantSearch(this.input.value, settings.searchDirsOnly);
      };
      const cb = h("input", { type: "checkbox" });
      cb.checked = settings.searchDirsOnly;
      cb.addEventListener("change", () => {
        settings.searchDirsOnly = cb.checked;
        saveSoon();
        rerun();
      });
      const useIndex = settings.useIndex && this.index?.state === "ready";
      const scopeBtn = (v: "all" | "here", label: string, title: string) => {
        const b = h("button", { class: "seg-btn" + (settings.searchScope === v ? " on" : ""), title }, label);
        b.addEventListener("click", () => {
          settings.searchScope = v;
          saveSoon();
          this.renderScope();
          rerun();
          this.input.focus();
        });
        return b;
      };
      const row1 = h("div", { class: "scope-row" });
      if (useIndex) row1.append(h("div", { class: "seg sm" }, scopeBtn("all", "전체", "색인 전체에서 찾기"), scopeBtn("here", "현재 폴더 아래", this.currentPath)));
      else row1.append(h("span", { class: "scope-label" }, "범위"), h("span", { class: "scope-path", title: this.currentPath }, this.currentPath));
      row1.append(h("label", { class: "scope-opt" }, cb, "폴더만"));
      this.scopeEl.append(row1, this.indexLine());
      this.scopeEl.hidden = false;
    } else if (terms(this.filter).length) {
      this.scopeEl.append(h("span", { class: "scope-hint" }, `Enter 열기 · ${isMac() ? "⌘" : "Ctrl"}+Enter 하위 전체에서 폴더 찾기`));
      this.scopeEl.hidden = false;
    } else this.scopeEl.hidden = true;
  }

  setIndexStatus(st: IndexStatus | null) {
    this.index = st;
    if (settings.searchMode === "files") this.renderScope();
  }

  private indexLine(): HTMLElement {
    const st = this.index;
    const line = h("div", { class: "index-line" });
    if (!settings.useIndex) {
      line.append(h("span", { class: "dot off" }), "색인 꺼짐 — Enter로 폴더를 직접 훑어 검색 (설정에서 켜기)");
      return line;
    }
    const n = (x: number) => x.toLocaleString("ko-KR");
    if (!st || st.state === "none" || st.state === "loading") line.append(h("span", { class: "dot busy" }), "색인 불러오는 중…");
    else if (st.state === "building") line.append(h("span", { class: "dot busy" }), `색인 만드는 중… ${n(st.scanned)}개`);
    else {
      line.append(h("span", { class: "dot on" }), `색인 ${n(st.count)}개${st.watching ? " · 실시간" : ""}`);
      if (st.scanned > 0) line.append(h("span", { class: "muted" }, ` · 갱신 중 ${n(st.scanned)}`));
      const re = h("button", { class: "link-btn", title: "디스크 전체를 다시 훑어 색인을 새로 만듭니다" }, "다시 색인");
      re.addEventListener("click", () => this.host.rebuildIndex());
      line.append(re);
    }
    return line;
  }

  // ---------------------------------------------------------------- tree
  private async expand(n: Node, open = true) {
    if (n.children === null && !n.loading) {
      n.loading = true;
      this.render();
      try {
        const subs = await api.listSubdirs(n.path, settings.showHidden);
        n.children = subs.map((s) => ({ name: s.name, path: s.path, hasChildren: s.hasChildren, children: null, expanded: false, loading: false, parent: n }));
      } catch (e) {
        n.children = [];
        toast(errMsg(e), "error");
      }
      n.loading = false;
      n.hasChildren = (n.children?.length ?? 0) > 0;
    }
    n.expanded = open;
    this.render();
  }

  /** Expand the tree down to `path` and highlight it. */
  async follow(path: string) {
    this.currentPath = path;
    this.renderScope();
    const seq = ++this.followSeq;
    const root = this.roots.filter((r) => isInside(path, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!root) {
      this.render();
      return;
    }
    let cur: Node = root;
    while (!samePath(cur.path, path)) {
      if (cur.children === null) {
        await this.expand(cur, true);
        if (seq !== this.followSeq) return;
      } else cur.expanded = true;
      const next: Node | undefined = cur.children?.find((c) => isInside(path, c.path));
      if (!next) break;
      cur = next;
    }
    this.cursorKey = "n:" + cur.path;
    this.render();
    const row = this.rows.find((r) => r.key === this.cursorKey);
    row?.el.scrollIntoView({ block: "nearest" });
  }

  /** Reload children of loaded nodes (after hidden-files toggle or folder changes). */
  async reloadTree() {
    const walk = (n: Node) => {
      n.children = null;
      n.expanded = false;
    };
    this.roots.forEach(walk);
    if (this.currentPath) await this.follow(this.currentPath);
    else this.render();
  }

  /** A folder changed on disk: refresh its children if loaded. */
  async refreshNode(path: string) {
    const find = (ns: Node[] | null): Node | undefined => {
      for (const n of ns ?? []) {
        if (samePath(n.path, path)) return n;
        if (isInside(path, n.path)) return find(n.children);
      }
    };
    const n = find(this.roots);
    if (n && n.children !== null) {
      const expandedPaths = new Set<string>();
      const collect = (x: Node) => {
        if (x.expanded) expandedPaths.add(x.path);
        x.children?.forEach(collect);
      };
      collect(n);
      n.children = null;
      await this.expand(n, n.expanded);
      for (const c of (n.children as Node[] | null) ?? []) if (expandedPaths.has(c.path)) await this.expand(c, true);
    }
  }

  /** Folder selected in the tree (keyboard cursor / clicked row), else the current folder. */
  selectedTreePath(): string {
    const r = this.rows.find((x) => x.key === this.cursorKey);
    return r?.path ?? this.currentPath;
  }

  // ---------------------------------------------------------------- favorites
  addFavorite(path: string) {
    if (settings.favorites.some((f) => samePath(f.path, path))) {
      toast("이미 즐겨찾기에 있습니다.");
      return;
    }
    settings.favorites.push({ name: baseName(path) || path, path });
    saveSoon();
    this.render();
    toast(`즐겨찾기에 추가: ${baseName(path) || path}`, "ok");
  }

  private favMenu(i: number, x: number, y: number) {
    const f = settings.favorites[i];
    menu(x, y, [
      { label: "열기", action: () => this.host.navigate(f.path) },
      { label: "새 탭에서 열기", action: () => this.host.navigate(f.path, "tab") },
      { label: "반대 패널에서 열기", action: () => this.host.navigate(f.path, "other") },
      "sep",
      {
        label: "이름 바꾸기…",
        action: async () => {
          const n = await prompt("즐겨찾기 이름", "표시 이름", f.name);
          if (n?.trim()) {
            f.name = n.trim();
            saveSoon();
            this.render();
          }
        },
      },
      { label: "위로", disabled: i === 0, action: () => this.moveFav(i, i - 1) },
      { label: "아래로", disabled: i === settings.favorites.length - 1, action: () => this.moveFav(i, i + 1) },
      "sep",
      {
        label: "즐겨찾기에서 제거",
        danger: true,
        action: () => {
          settings.favorites.splice(i, 1);
          saveSoon();
          this.render();
        },
      },
    ]);
  }

  private moveFav(from: number, to: number) {
    const fs = settings.favorites;
    if (to < 0 || to >= fs.length || from === to) return;
    const [f] = fs.splice(from, 1);
    fs.splice(to, 0, f);
    saveSoon();
    this.render();
  }

  // ---------------------------------------------------------------- rendering
  private firstMatch(): Row | undefined {
    const ts = terms(this.filter);
    if (!ts.length) return undefined;
    return this.rows.find((r) => r.el.classList.contains("match"));
  }

  private setCursor(key: string, scroll = true) {
    this.cursorKey = key;
    for (const r of this.rows) r.el.classList.toggle("kcursor", r.key === key);
    if (scroll) this.rows.find((r) => r.key === key)?.el.scrollIntoView({ block: "nearest" });
  }

  private section(id: string, title: string, actions: HTMLElement[], content: HTMLElement[], onDropHeader?: (e: DragEvent) => void) {
    const collapsed = !!settings.collapsed[id] && !terms(this.filter).length;
    const head = h(
      "div",
      { class: "sb-section-head" + (collapsed ? " collapsed" : "") },
      h("span", { class: "sb-chev", html: ICONS.chevron }),
      h("span", { class: "sb-section-title" }, title),
      h("span", { class: "sb-actions" }, ...actions),
    );
    head.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".sb-actions")) return;
      settings.collapsed[id] = !settings.collapsed[id];
      saveSoon();
      this.render();
    });
    const sec = h("div", { class: "sb-section", "data-id": id }, head);
    if (onDropHeader) {
      head.addEventListener("dragover", (e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        head.classList.add("drop-target");
      });
      head.addEventListener("dragleave", () => head.classList.remove("drop-target"));
      head.addEventListener("drop", (e) => {
        e.preventDefault();
        onDropHeader(e);
        endDrag();
      });
    }
    if (!collapsed) sec.append(h("div", { class: "sb-section-body" }, ...content));
    return sec;
  }

  private dropTarget(el: HTMLElement, path: string) {
    el.addEventListener("dragover", (e) => {
      if (!isFileDrag(e) || dnd.paths.some((p) => samePath(p, path)) || samePath(dnd.from, path)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = e.shiftKey ? "move" : "copy";
      el.classList.add("drop-target");
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop-target"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      const paths = [...dnd.paths];
      endDrag();
      if (paths.length) this.host.dropPaths(paths, path, e.shiftKey);
    });
  }

  private item(key: string, path: string, icon: string, label: string, ts: string[], opts: { depth?: number; sub?: string; node?: Node; cls?: string; title?: string } = {}) {
    const name = h("span", { class: "sb-name" });
    highlight(name, label, ts);
    const matched = ts.length > 0 && matchesAll(label, ts);
    const el = h(
      "div",
      {
        class: "sb-row" + (opts.cls ? " " + opts.cls : "") + (matched ? " match" : ts.length ? " dim" : "") + (this.currentPath && samePath(this.currentPath, path) ? " current" : "") + (this.cursorKey === key ? " kcursor" : ""),
        title: opts.title ?? path,
        style: `--depth:${opts.depth ?? 0}`,
      },
      opts.node ? this.twisty(opts.node) : h("span", { class: "sb-twisty empty" }),
      h("span", { class: "sb-ic", html: icon }),
      name,
      opts.sub ? h("span", { class: "sb-sub" }, opts.sub) : null,
    );
    el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".sb-twisty")) return;
      this.setCursor(key, false);
      const mod = isMac() ? e.metaKey : e.ctrlKey;
      this.host.navigate(path, mod ? "tab" : "active");
    });
    el.addEventListener("auxclick", (e) => {
      if (e.button === 1) this.host.navigate(path, "tab");
    });
    this.dropTarget(el, path);
    this.rows.push({ key, path, el, node: opts.node });
    return el;
  }

  private twisty(n: Node) {
    const t = h("span", { class: "sb-twisty" + (n.expanded ? " open" : "") + (!n.hasChildren ? " empty" : "") + (n.loading ? " loading" : ""), html: n.hasChildren ? ICONS.chevron : "" });
    t.addEventListener("click", (e) => {
      e.stopPropagation();
      this.expand(n, !n.expanded);
    });
    return t;
  }

  render() {
    const ts = settings.searchMode === "tree" ? terms(this.filter) : [];
    this.rows = [];
    const scroll = this.body.scrollTop;

    // favorites
    const favRows: HTMLElement[] = [];
    settings.favorites.forEach((f, i) => {
      if (ts.length && !matchesAll(f.name, ts) && !matchesAll(f.path, ts)) return;
      const el = this.item("f:" + i, f.path, ICONS.starFill, f.name, ts, { cls: "fav" });
      el.draggable = true;
      el.addEventListener("dragstart", (e) => {
        e.dataTransfer?.setData(FAV_TYPE, String(i));
        startDrag(e, [f.path], parentOf(f.path) ?? "");
      });
      el.addEventListener("dragend", endDrag);
      el.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types.includes(FAV_TYPE)) {
          e.preventDefault();
          el.classList.add("drop-target");
        }
      });
      el.addEventListener(
        "drop",
        (e) => {
          const from = e.dataTransfer?.getData(FAV_TYPE);
          if (from) {
            e.preventDefault();
            e.stopImmediatePropagation();
            endDrag();
            this.moveFav(Number(from), i);
          }
        },
        true,
      );
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.favMenu(i, e.clientX, e.clientY);
      });
      favRows.push(el);
    });
    if (!settings.favorites.length && !ts.length) favRows.push(h("div", { class: "sb-empty" }, "Ctrl+D 또는 폴더를 여기로 끌어 추가"));
    const addBtn = h("button", { class: "icon-btn sm", title: "현재 폴더 추가 (Ctrl+D)", html: ICONS.plus });
    addBtn.addEventListener("click", () => this.addFavorite(this.host.activePath()));
    const favSec = this.section("fav", "즐겨찾기", [addBtn], favRows, () => {
      for (const p of dnd.paths) this.addFavorite(p);
    });

    // places
    const placeRows: HTMLElement[] = [];
    for (const p of this.places) {
      if (ts.length && !matchesAll(p.label, ts)) continue;
      placeRows.push(this.item("p:" + p.path, p.path, placeIcon(p.kind), p.label, ts));
    }
    const placeSec = this.section("places", "위치", [], placeRows);

    // tree
    const treeRows: HTMLElement[] = [];
    const visible = (n: Node): boolean => matchesAll(n.name, ts) || !!n.children?.some(visible);
    const walk = (n: Node, depth: number) => {
      if (ts.length && !visible(n)) return;
      const icon = n.parent ? ICONS.folder : placeIcon(n.kind ?? "drive");
      treeRows.push(this.item("n:" + n.path, n.path, icon, n.label ?? n.name, ts, { depth, node: n, cls: n.parent ? "" : "root" }));
      const open = ts.length ? !!n.children?.some(visible) : n.expanded;
      if (open && n.children) for (const c of n.children) walk(c, depth + 1);
    };
    for (const r of this.roots) walk(r, 0);
    if (ts.length && !treeRows.length) treeRows.push(h("div", { class: "sb-empty" }, "펼쳐진 폴더 중 일치 없음"));
    const reload = h("button", { class: "icon-btn sm", title: "트리 새로고침", html: ICONS.refresh });
    reload.addEventListener("click", () => this.reloadTree());
    const sizeBtn = h("button", { class: "chip sm sb-analyze", title: "트리에서 선택한 폴더의 용량 분석 (병렬, TreeSize 방식)", html: ICONS.pie + "<span>용량 분석</span>" });
    sizeBtn.addEventListener("click", () => this.host.analyze(this.selectedTreePath()));
    const treeSec = this.section("tree", "폴더 트리", [sizeBtn, reload], treeRows);

    this.body.replaceChildren(favSec, placeSec, treeSec);
    this.body.scrollTop = scroll;
    this.renderScope();
  }

  // ---------------------------------------------------------------- keyboard (tree body focused)
  handleKey(e: KeyboardEvent): boolean {
    if (isMac() ? e.metaKey : e.ctrlKey) return false;
    const i = this.rows.findIndex((r) => r.key === this.cursorKey);
    const cur = this.rows[i];
    switch (e.key) {
      case "ArrowDown":
        if (this.rows.length) this.setCursor(this.rows[Math.min(this.rows.length - 1, i + 1)].key);
        return true;
      case "ArrowUp":
        if (i <= 0) this.focusInput();
        else this.setCursor(this.rows[i - 1].key);
        return true;
      case "Home":
        if (this.rows[0]) this.setCursor(this.rows[0].key);
        return true;
      case "End":
        if (this.rows.length) this.setCursor(this.rows[this.rows.length - 1].key);
        return true;
      case "ArrowRight":
        if (cur?.node) {
          if (!cur.node.expanded && cur.node.hasChildren) this.expand(cur.node, true);
          else if (cur.node.children?.length && i + 1 < this.rows.length) this.setCursor(this.rows[i + 1].key);
        }
        return true;
      case "ArrowLeft":
        if (cur?.node) {
          if (cur.node.expanded) this.expand(cur.node, false);
          else if (cur.node.parent) this.setCursor("n:" + cur.node.parent.path);
        }
        return true;
      case "Enter":
        if (cur) this.host.navigate(cur.path);
        return true;
      case "Escape":
        this.host.focusPane();
        return true;
      case "F5":
        this.reloadTree();
        return true;
    }
    if (e.key.length === 1 && !e.altKey && !e.ctrlKey && !e.metaKey && e.key !== " ") {
      closeMenu();
      this.focusInput("tree");
      this.input.value = e.key;
      this.input.dispatchEvent(new Event("input"));
      return true;
    }
    return false;
  }
}
