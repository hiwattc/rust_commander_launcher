// Java decompiler (JD-GUI style): drop a jar / war / ear / class, everything is decompiled at once
// (bundled Vineflower on the Rust side, cached), then browse packages on the left and read clean
// source on the right. Also used by the compare view to compare jars by their source.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errMsg } from "./api";
import { menu, toast } from "./dialogs";
import { dnd, endDrag, isFileDrag } from "./dnd";
import { fmtInt, fmtSize, h } from "./format";
import { ICONS, fileIcon } from "./icons";
import { baseName } from "./paths";
import { saveSoon, settings } from "./settings";
import { highlight, languageFor } from "./viewer";

export interface DecompOutput {
  dir: string;
  /** Single .class input: its .java file. */
  main: string | null;
  cached: boolean;
}
export interface DecompProgress {
  loaded: number;
  done: number;
}
interface DoneEvent {
  id: number;
  output: DecompOutput | null;
  error: { userMessage: string; detail: string } | null;
  cancelled: boolean;
  classes: number;
  elapsedMs: number;
}

export const DECOMPILABLE = /\.(jar|war|ear|class)$/i;
export const isDecompilable = (path: string) => DECOMPILABLE.test(path);

// ---------------------------------------------------------------- job routing
const waiting = new Map<number, { resolve: (d: DoneEvent) => void; progress?: (p: DecompProgress) => void }>();
/** Results that arrived before the caller knew its job id (cached results come back at once). */
const early = new Map<number, DoneEvent>();
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  listen<{ id: number } & DecompProgress>("decompile-progress", (e) => waiting.get(e.payload.id)?.progress?.(e.payload));
  listen<DoneEvent>("decompile-done", (e) => {
    const w = waiting.get(e.payload.id);
    if (w) {
      waiting.delete(e.payload.id);
      w.resolve(e.payload);
    } else early.set(e.payload.id, e.payload);
  });
}

export interface DecompJob {
  id: number;
  done: Promise<DoneEvent>;
  cancel(): void;
}

/** Start decompiling `path`. `pure`: settings for comparisons (no comments, no build-noise files). */
export async function startDecompile(path: string, pure: boolean, progress?: (p: DecompProgress) => void, force = false): Promise<DecompJob> {
  wire();
  const id = await invoke<number>("decompile_start", {
    path,
    options: { comments: settings.decompComments, errorDump: settings.decompErrorDump, pure },
    javaPath: settings.javaPath,
    force,
  });
  const done = new Promise<DoneEvent>((resolve) => {
    const e = early.get(id);
    if (e) {
      early.delete(id);
      resolve(e);
    } else waiting.set(id, { resolve, progress });
  });
  return { id, done, cancel: () => api.cancelJob(id).catch(() => {}) };
}

/** Decompile and wait; throws the error message, null when cancelled. */
export async function decompile(path: string, pure: boolean, progress?: (p: DecompProgress) => void, onJob?: (j: DecompJob) => void): Promise<{ out: DecompOutput; classes: number; elapsedMs: number } | null> {
  const job = await startDecompile(path, pure, progress);
  onJob?.(job);
  const d = await job.done;
  if (d.error) throw new Error(d.error.userMessage + (d.error.detail && d.error.detail !== path ? `\n${d.error.detail.split("\n").slice(-3).join("\n")}` : ""));
  if (d.cancelled || !d.output) return null;
  return { out: d.output, classes: d.classes, elapsedMs: d.elapsedMs };
}

export function progressText(p: DecompProgress | null): string {
  if (!p || (!p.loaded && !p.done)) return "Java 시작 중…";
  if (!p.done) return `클래스 읽는 중 ${fmtInt(p.loaded)}개`;
  return `디컴파일 ${fmtInt(p.done)} / 약 ${fmtInt(Math.max(p.done, p.loaded))}`;
}

// ---------------------------------------------------------------- tree model
export interface TreeNode {
  /** Display name: packages are joined with '.' (com.example.app). */
  name: string;
  /** Path relative to the output folder ('/'). */
  rel: string;
  dir: boolean;
  children: TreeNode[];
}

/** Folder tree from relative file paths; chains of single sub-folders are merged like packages
 * (JD-GUI: "com.example.service"). Folders first, then names. */
export function buildTree(files: string[]): TreeNode {
  const root: TreeNode = { name: "", rel: "", dir: true, children: [] };
  const dirs = new Map<string, TreeNode>([["", root]]);
  const dirOf = (rel: string): TreeNode => {
    const hit = dirs.get(rel);
    if (hit) return hit;
    const i = rel.lastIndexOf("/");
    const parent = dirOf(i < 0 ? "" : rel.slice(0, i));
    const n: TreeNode = { name: rel.slice(i + 1), rel, dir: true, children: [] };
    parent.children.push(n);
    dirs.set(rel, n);
    return n;
  };
  for (const f of files) {
    const i = f.lastIndexOf("/");
    dirOf(i < 0 ? "" : f.slice(0, i)).children.push({ name: f.slice(i + 1), rel: f, dir: false, children: [] });
  }
  const tidy = (n: TreeNode) => {
    for (const c of n.children) if (c.dir) tidy(c);
    for (let k = 0; k < n.children.length; k++) {
      let c = n.children[k];
      while (c.dir && c.children.length === 1 && c.children[0].dir) {
        const only = c.children[0];
        c = { ...only, name: `${c.name}.${only.name}` };
      }
      n.children[k] = c;
    }
    n.children.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, "en", { sensitivity: "base" })));
  };
  tidy(root);
  return root;
}

const extOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");
const IMAGE = /^(png|jpe?g|gif|webp|bmp|ico|svg)$/;

export interface DecompHost {
  onClose(): void;
  onMax(): void;
  /** Open a folder in the active pane (select an item in it). */
  reveal(dir: string, select?: string): void;
  edit(path: string): void;
}

interface Opened {
  input: string;
  out: DecompOutput;
  files: string[];
  tree: TreeNode;
  open: Set<string>;
  sel: string | null;
  summary: string;
}

export class DecompView {
  readonly el: HTMLElement;
  on = false;
  max = false;
  private head: HTMLElement;
  private slot: HTMLElement;
  private bar: HTMLElement;
  private body: HTMLElement;
  private treeEl: HTMLElement;
  private srcEl: HTMLElement;
  private input = "";
  private cur: Opened | null = null;
  /** Nested jars opened from inside another one (back button). */
  private stack: Opened[] = [];
  private job: DecompJob | null = null;
  private running = false;
  private started = 0;
  private msg = "";
  private filter = "";
  private srcText = "";

  constructor(private host: DecompHost) {
    this.head = h("div", { class: "qv-head" });
    this.slot = h("div", { class: "cmp-slots" });
    this.bar = h("div", { class: "cmp-bar" });
    this.treeEl = h("div", { class: "dc-tree", tabindex: "0" });
    this.srcEl = h("div", { class: "dc-src" });
    this.body = h("div", { class: "qv-body dc-body", tabindex: "-1" });
    this.el = h("div", { class: "quickview decomp-view" }, this.head, this.slot, this.bar, this.body);
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    this.head.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("button")) this.toggleMax();
    });
    this.treeEl.addEventListener("keydown", (e) => this.onKey(e));
    this.body.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.running) {
        e.preventDefault();
        e.stopPropagation();
        this.job?.cancel();
      }
    });
    // Drop anywhere on the view.
    this.el.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      this.slot.firstElementChild?.classList.add("drop-target");
    });
    this.el.addEventListener("dragleave", (e) => {
      if (!this.el.contains(e.relatedTarget as Node)) this.slot.firstElementChild?.classList.remove("drop-target");
    });
    this.el.addEventListener("drop", (e) => {
      const paths = [...dnd.paths];
      endDrag();
      this.slot.firstElementChild?.classList.remove("drop-target");
      if (!paths.length) return;
      e.preventDefault();
      const p = paths.find(isDecompilable);
      if (!p) return toast("jar · war · ear · class 파일을 놓으세요.", "error");
      this.open(p);
    });
  }

  hasFocus() {
    return this.el.contains(document.activeElement);
  }

  focus() {
    (this.cur ? this.treeEl : this.body).focus();
  }

  toggleMax(on = !this.max) {
    if (on === this.max) return;
    this.max = on;
    this.host.onMax();
    this.renderHead();
  }

  /** Panel hidden: stop a running job (the result stays for when it is shown again). */
  hide() {
    if (this.running) this.job?.cancel();
    this.max = false;
  }

  /** Decompile `path` (all of it) and show it. */
  async open(path: string, nested = false, force = false) {
    if (this.running) this.job?.cancel();
    if (nested && this.cur) this.stack.push(this.cur);
    else if (!nested) this.stack = [];
    this.input = path;
    this.cur = null;
    this.msg = "";
    this.filter = "";
    this.running = true;
    this.started = Date.now();
    this.render();
    this.renderProgress(null);
    let res: Awaited<ReturnType<typeof decompile>>;
    try {
      const job = await startDecompile(path, false, (p) => this.input === path && this.renderProgress(p), force);
      this.job = job;
      const d = await job.done;
      if (this.input !== path) return;
      if (d.error) throw new Error(d.error.userMessage);
      res = d.cancelled || !d.output ? null : { out: d.output, classes: d.classes, elapsedMs: d.elapsedMs };
    } catch (e) {
      if (this.input !== path) return;
      this.running = false;
      this.msg = e instanceof Error ? e.message : errMsg(e);
      return this.render();
    }
    this.running = false;
    if (!res) {
      this.msg = "디컴파일을 중지했습니다.";
      return this.render();
    }
    const files = await invoke<string[]>("decompile_files", { dir: res.out.dir });
    const sources = files.filter((f) => /\.(java|kt)$/i.test(f)).length;
    const o: Opened = {
      input: path,
      out: res.out,
      files,
      tree: buildTree(files),
      open: new Set(),
      sel: null,
      summary: `소스 ${fmtInt(sources)}개 · 파일 ${fmtInt(files.length)}개 · ${res.out.cached ? "캐시에서 열기" : `${(res.elapsedMs / 1000).toFixed(1)}초`}`,
    };
    // Open the first levels down to the first source file (like JD-GUI showing the packages).
    let n = o.tree;
    while (n.children.length && n.children[0].dir) {
      n = n.children[0];
      o.open.add(n.rel);
    }
    const main = res.out.main ? res.out.main.slice(res.out.dir.length + 1).replace(/\\/g, "/") : null;
    o.sel = main ?? (n.children.find((c) => !c.dir)?.rel ?? null);
    this.cur = o;
    this.render();
    if (o.sel) this.showFile(o.sel);
    this.treeEl.focus();
  }

  private back() {
    const prev = this.stack.pop();
    if (!prev) return;
    this.cur = prev;
    this.input = prev.input;
    this.msg = "";
    this.render();
    if (prev.sel) this.showFile(prev.sel);
    this.treeEl.focus();
  }

  // ---------------------------------------------------------------- rendering
  private btn(icon: string, title: string, f: () => void, label?: string, on = false, disabled = false) {
    const b = h("button", { class: (label ? "chip sm" : "icon-btn sm") + (on ? " on" : ""), title, html: icon + (label ? `<span>${label}</span>` : ""), disabled });
    b.addEventListener("click", f);
    return b;
  }

  render() {
    this.renderHead();
    this.renderSlot();
    this.renderBar();
    if (this.running) return;
    if (!this.cur) {
      this.body.replaceChildren(
        h(
          "div",
          { class: "cmp-empty" },
          this.msg ? h("div", { class: "cmp-err" }, ...this.msg.split("\n").map((l) => h("div", {}, l))) : null,
          h("div", { class: "cmp-empty-ic", html: ICONS.java }),
          h("div", { class: "cmp-empty-title" }, "jar · war · ear · class 파일을 여기로 끌어다 놓으세요"),
          h("div", { class: "dim" }, "안에 든 클래스를 한 번에 모두 디컴파일합니다. 결과는 캐시에 남아 다음에는 바로 열립니다."),
          h("div", { class: "dim" }, "Java 17 이상이 필요합니다 (설정 › Java 경로, 비우면 자동으로 찾음)."),
        ),
      );
      return;
    }
    this.renderTree();
    this.body.replaceChildren(h("div", { class: "dc-split" }, this.treeEl, this.srcEl));
  }

  private renderHead() {
    const title = this.input ? `Java 디컴파일 — ${baseName(this.input)}` : "Java 디컴파일";
    const meta = this.running ? "디컴파일 중…" : this.cur ? this.cur.summary : this.msg ? "" : "Vineflower · 주석·줄 번호 없이 깔끔하게";
    const c = this.cur;
    this.head.replaceChildren(
      h("span", { class: "qv-ic", html: ICONS.java }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name", title: this.input }, title), h("div", { class: "qv-meta" }, meta)),
      this.running ? this.btn(ICONS.close, "중지 (Esc)", () => this.job?.cancel(), "중지") : this.btn(ICONS.refresh, "다시 디컴파일 (캐시 무시)", () => this.input && this.open(this.input, false, true), undefined, false, !this.input),
      c ? this.btn(ICONS.folder, "디컴파일된 폴더를 패널에서 열기 (복사·검색 등)", () => this.host.reveal(c.out.dir)) : "",
      this.btn(this.max ? ICONS.restore : ICONS.maximize, this.max ? "원래 크기로 (머리글 더블클릭)" : "넓게 보기 — 파일 패널 영역 전체 (머리글 더블클릭)", () => this.toggleMax()),
      this.btn(ICONS.close, "닫기", () => this.host.onClose()),
    );
  }

  private renderSlot() {
    const input = h("input", { class: "cmp-path", value: this.input, placeholder: "여기로 jar · war · ear · class 파일을 끌어다 놓기 · 경로 입력", spellcheck: "false" });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && input.value.trim()) this.open(input.value.trim());
    });
    this.slot.replaceChildren(h("div", { class: "cmp-slot dc-slot" + (this.input ? " set" : "") }, h("span", { class: "cmp-slot-ic", html: ICONS.java }), input));
  }

  private renderBar() {
    if (!this.cur || this.running) {
      this.bar.hidden = true;
      return;
    }
    const items: (HTMLElement | string)[] = [];
    const prev = this.stack[this.stack.length - 1];
    if (prev) items.push(this.btn(ICONS.back, `돌아가기: ${baseName(prev.input)}`, () => this.back(), baseName(prev.input)));
    const find = h("input", { class: "cmp-exclude dc-find", value: this.filter, placeholder: "클래스·파일 찾기", spellcheck: "false" });
    find.addEventListener("input", () => {
      this.filter = find.value;
      this.renderTree();
    });
    find.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        find.value = this.filter = "";
        this.renderTree();
        this.treeEl.focus();
      }
      if (e.key === "Enter" || e.key === "ArrowDown") {
        e.preventDefault();
        this.treeEl.focus();
        this.move(1);
      }
    });
    items.push(find, h("span", { class: "tb-spacer" }));
    const toggle = (label: string, key: "decompComments" | "decompErrorDump", title: string) =>
      this.btn("", title, () => {
        settings[key] = !settings[key];
        saveSoon();
        if (this.input) this.open(this.input);
      }, label, settings[key]);
    items.push(
      toggle("디컴파일러 주석", "decompComments", "디컴파일이 애매한 곳에 붙는 '// $VF: …' 설명 주석 (기본 끔)"),
      toggle("오류 덤프", "decompErrorDump", "디컴파일하지 못한 메서드 안에 바이트코드·예외 내용 넣기 (기본 끔)"),
      this.btn("", "소스 앞에 줄 번호 표시 (기본 끔)", () => {
        settings.decompLineNumbers = !settings.decompLineNumbers;
        saveSoon();
        this.renderBar();
        this.paintSource();
      }, "줄 번호", settings.decompLineNumbers),
    );
    this.bar.replaceChildren(...items);
    this.bar.hidden = false;
  }

  private renderProgress(p: DecompProgress | null) {
    if (!this.running) return;
    const secs = ((Date.now() - this.started) / 1000).toFixed(1);
    this.body.replaceChildren(
      h(
        "div",
        { class: "sv-progress" },
        h("div", { class: "sv-big" }, p?.done ? `${fmtInt(p.done)}개` : "…"),
        h("div", {}, `${progressText(p)} · ${secs}초`),
        h("div", { class: "sv-current", title: this.input }, this.input),
        h("div", { class: "job-bar sv-indeterminate" }, h("div", { class: "job-fill" })),
        h("div", { class: "dim" }, "Esc: 중지"),
      ),
    );
  }

  // ---------------------------------------------------------------- tree
  /** Visible rows (filter: flat list of matching files). */
  private rows(): { n: TreeNode; depth: number }[] {
    const c = this.cur;
    if (!c) return [];
    const q = this.filter.trim().toLowerCase();
    if (q) {
      return c.files
        .filter((f) => baseName(f).toLowerCase().includes(q) || f.toLowerCase().replace(/\//g, ".").includes(q))
        .slice(0, 2000)
        .map((f) => ({ n: { name: f.replace(/\//g, "."), rel: f, dir: false, children: [] }, depth: 0 }));
    }
    const out: { n: TreeNode; depth: number }[] = [];
    const walk = (n: TreeNode, depth: number) => {
      for (const ch of n.children) {
        out.push({ n: ch, depth });
        if (ch.dir && c.open.has(ch.rel)) walk(ch, depth + 1);
      }
    };
    walk(c.tree, 0);
    return out;
  }

  private renderTree() {
    const c = this.cur;
    if (!c) return;
    const frag = document.createDocumentFragment();
    for (const { n, depth } of this.rows()) {
      const open = c.open.has(n.rel);
      const ext = extOf(n.name);
      const isPkg = n.dir && !/[-\s]/.test(n.name) && n.rel !== "META-INF";
      const el = h(
        "div",
        { class: "dc-row" + (c.sel === n.rel ? " sel" : "") + (n.dir ? " dir" : ""), style: `--depth:${depth}`, title: n.rel, "data-rel": n.rel },
        h("span", { class: "sb-twisty" + (open ? " open" : "") + (n.dir ? "" : " empty"), html: n.dir ? ICONS.chevron : "" }),
        h("span", { class: "f-ic" + (n.dir ? (isPkg ? " pkg" : " folder") : ""), html: n.dir ? (isPkg ? ICONS.pkg : ICONS.folder) : /^(java|kt)$/.test(ext) ? ICONS.javaFile : fileIcon(ext) }),
        h("span", { class: "dc-label" }, /^(java|kt)$/.test(ext) && !this.filter ? n.name.slice(0, -(ext.length + 1)) : n.name),
      );
      el.addEventListener("click", () => this.activate(n, false));
      el.addEventListener("dblclick", () => this.activate(n, true));
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const full = this.full(n.rel);
        menu(e.clientX, e.clientY, [
          ...(isDecompilable(n.name) && !n.dir ? [{ label: "이 jar도 디컴파일", icon: ICONS.java, action: () => this.open(full, true) }] : []),
          { label: "패널에서 보기", action: () => (n.dir ? this.host.reveal(full) : this.host.reveal(this.full(n.rel.slice(0, Math.max(0, n.rel.lastIndexOf("/")))), full)) },
          ...(!n.dir ? [{ label: "vi로 열기", action: () => this.host.edit(full) }] : []),
          { label: "경로 복사", action: () => api.clipboardWrite(full).catch(() => {}) },
        ]);
      });
      frag.append(el);
    }
    this.treeEl.replaceChildren(frag);
    if (!this.treeEl.childElementCount) this.treeEl.append(h("div", { class: "qv-msg dim" }, this.filter ? "찾는 이름이 없습니다" : "비어 있습니다"));
  }

  private full(rel: string) {
    const c = this.cur!;
    const sep = c.out.dir.includes("\\") ? "\\" : "/";
    return rel ? c.out.dir + sep + rel.split("/").join(sep) : c.out.dir;
  }

  private activate(n: TreeNode, dbl: boolean) {
    const c = this.cur!;
    if (n.dir) {
      if (c.open.has(n.rel)) c.open.delete(n.rel);
      else c.open.add(n.rel);
      c.sel = n.rel;
      this.renderTree();
      return;
    }
    c.sel = n.rel;
    this.renderTree();
    if (dbl && isDecompilable(n.name)) return void this.open(this.full(n.rel), true);
    this.showFile(n.rel);
  }

  private move(d: number) {
    const rows = this.rows();
    if (!rows.length || !this.cur) return;
    const i = rows.findIndex((r) => r.n.rel === this.cur!.sel);
    const k = Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + d));
    const r = rows[k];
    this.cur.sel = r.n.rel;
    this.renderTree();
    this.treeEl.querySelector(".dc-row.sel")?.scrollIntoView({ block: "nearest" });
    if (!r.n.dir) this.showFile(r.n.rel);
  }

  private onKey(e: KeyboardEvent) {
    const c = this.cur;
    if (!c || e.ctrlKey || e.metaKey || e.altKey) return;
    const rows = this.rows();
    const cur = rows.find((r) => r.n.rel === c.sel)?.n;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const page = Math.max(1, Math.floor(this.treeEl.clientHeight / ((this.treeEl.querySelector<HTMLElement>(".dc-row")?.offsetHeight || 24))) - 2);
    switch (e.key) {
      case "ArrowDown":
        return stop(), this.move(1);
      case "ArrowUp":
        return stop(), this.move(-1);
      case "PageDown":
        return stop(), this.move(page);
      case "PageUp":
        return stop(), this.move(-page);
      case "ArrowRight":
        stop();
        if (cur?.dir && !c.open.has(cur.rel)) {
          c.open.add(cur.rel);
          this.renderTree();
        } else this.move(1);
        return;
      case "ArrowLeft": {
        stop();
        if (cur?.dir && c.open.has(cur.rel)) {
          c.open.delete(cur.rel);
          this.renderTree();
          return;
        }
        // Up to the parent package.
        const i = rows.findIndex((r) => r.n.rel === c.sel);
        for (let k = i - 1; k >= 0; k--)
          if (rows[k].depth < rows[i].depth) {
            c.sel = rows[k].n.rel;
            this.renderTree();
            this.treeEl.querySelector(".dc-row.sel")?.scrollIntoView({ block: "nearest" });
            return;
          }
        return;
      }
      case "Enter":
        stop();
        if (cur) this.activate(cur, true);
        return;
      case "Escape":
        if (this.stack.length) return stop(), this.back();
        return;
      case "F4":
        stop();
        if (cur && !cur.dir) this.host.edit(this.full(cur.rel));
        return;
    }
    // Type to search.
    if (e.key.length === 1 && !e.isComposing) {
      stop();
      this.filter += e.key;
      this.renderBar();
      this.renderTree();
      const f = this.bar.querySelector<HTMLInputElement>(".dc-find");
      f?.focus();
      f?.setSelectionRange(f.value.length, f.value.length);
    }
  }

  // ---------------------------------------------------------------- source
  private shown = "";

  private async showFile(rel: string) {
    const full = this.full(rel);
    this.shown = rel;
    const name = baseName(rel);
    const ext = extOf(name);
    const head = h(
      "div",
      { class: "dc-src-head" },
      h("span", { class: "dc-src-name", title: rel }, rel.replace(/\.(java|kt)$/, "").replace(/\//g, ".")),
      this.btn(ICONS.copy, "소스 복사", () => api.clipboardWrite(this.srcText).then(() => toast("소스를 복사했습니다")).catch(() => {}), undefined, false, false),
      this.btn(ICONS.rename, "vi로 열기 (F4)", () => this.host.edit(full)),
    );
    if (isDecompilable(name)) {
      const b = h("button", { class: "btn primary" }, "이 파일도 디컴파일");
      b.addEventListener("click", () => this.open(full, true));
      this.srcText = "";
      this.srcEl.replaceChildren(head, h("div", { class: "cmp-empty" }, h("div", { class: "cmp-empty-ic", html: ICONS.java }), h("div", {}, `${name} — 안에 든 라이브러리입니다`), b, h("div", { class: "dim" }, "더블클릭·Enter로도 열 수 있습니다. 왼쪽 위 버튼으로 돌아옵니다.")));
      return;
    }
    if (IMAGE.test(ext)) {
      try {
        const p = await api.preview(full);
        if (this.shown !== rel) return;
        this.srcText = "";
        this.srcEl.replaceChildren(head, p.kind === "image" ? h("div", { class: "dc-image" }, h("img", { src: `data:${p.mime};base64,${p.data}`, alt: name })) : h("div", { class: "qv-msg dim" }, "미리 볼 수 없습니다"));
      } catch (e) {
        this.srcEl.replaceChildren(head, h("div", { class: "qv-msg error" }, errMsg(e)));
      }
      return;
    }
    try {
      const r = await invoke<{ text: string }>("text_read", { path: full });
      if (this.shown !== rel) return;
      this.srcText = r.text;
      this.srcEl.replaceChildren(head, h("div", { class: "dc-code" }));
      this.paintSource();
    } catch (e) {
      if (this.shown !== rel) return;
      this.srcText = "";
      let size = "";
      try {
        const p = await api.preview(full);
        size = fmtSize(p.size);
      } catch {
        /* ignore */
      }
      this.srcEl.replaceChildren(head, h("div", { class: "qv-msg dim" }, `${errMsg(e)}${size ? ` (${size})` : ""}`));
    }
  }

  private paintSource() {
    const box = this.srcEl.querySelector<HTMLElement>(".dc-code");
    if (!box) return;
    const name = baseName(this.shown);
    const hl = highlight(this.srcText, languageFor(name, extOf(name)));
    const code = h("pre", { class: "qv-text hljs", html: hl.html });
    if (!settings.decompLineNumbers) return box.replaceChildren(code);
    const lines = this.srcText.split("\n").length;
    const nums = new Array(lines);
    for (let i = 0; i < lines; i++) nums[i] = i + 1;
    box.replaceChildren(h("div", { class: "qv-code" }, h("pre", { class: "qv-gutter", "aria-hidden": "true" }, nums.join("\n")), code));
  }
}
