// WinMerge-style comparison, shown in place of the other pane (or the whole area when widened).
// - Folders: both trees compared on the Rust side (sub-folders included); shown as one tree where
//   every row is coloured by its status and folders summarise what differs inside them.
// - Files: side-by-side text diff with changed characters marked, a change map and ↑/↓ navigation.
// Targets ① / ② are set by dragging files or folders from the panes / sidebar onto the slots.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errMsg, events } from "./api";
import { menu, toast, type MenuItem } from "./dialogs";
import { dnd, endDrag, isFileDrag } from "./dnd";
import { fmtDate, fmtInt, fmtSize, h, isMac } from "./format";
import { ICONS, fileIcon } from "./icons";
import { baseName } from "./paths";
import { decompile, isDecompilable, progressText, type DecompJob, type DecompProgress } from "./decompile";
import { saveSoon, settings } from "./settings";

export type Status = "same" | "diff" | "leftOnly" | "rightOnly" | "error";
interface Side {
  size: number;
  modified: number | null;
  isDir: boolean;
}
export interface Counts {
  same: number;
  diff: number;
  leftOnly: number;
  rightOnly: number;
  error: number;
}
export interface CmpNode {
  idx: number;
  name: string;
  rel: string;
  left: Side | null;
  right: Side | null;
  status: Status;
  note: string | null;
  counts: Counts;
  hasChildren: boolean;
  leftPath: string | null;
  rightPath: string | null;
}
interface Row {
  node: CmpNode;
  depth: number;
  open: boolean;
  children: Row[] | null;
  parent: Row | null;
}
export interface DiffRow {
  k: "e" | "c" | "d" | "i";
  l?: number;
  r?: number;
  a?: string;
  b?: string;
  lm?: [number, number][];
  rm?: [number, number][];
}
interface TextInfo {
  encoding: string;
  eol: string;
  lines: number;
  size: number;
}
type FileDiff =
  | { kind: "text"; rows: DiffRow[]; left: TextInfo; right: TextInfo; blocks: number; identical: boolean }
  | { kind: "binary"; identical: boolean; firstDiff: number | null; leftSize: number; rightSize: number };

export type Filter = "all" | "changes" | "same" | "diff" | "leftOnly" | "rightOnly";

export interface CompareHost {
  onClose(): void;
  /** Widened / restored: re-layout the panes. */
  onMax(): void;
  /** Show the item in the active pane. */
  reveal(path: string, isDir: boolean): void;
  /** Copy `sources` into `destDir` (conflict dialog as usual). */
  copy(sources: string[], destDir: string): Promise<void>;
  edit(path: string): void;
}

const STATUS_LABEL: Record<Status, string> = { same: "같음", diff: "다름", leftOnly: "왼쪽만", rightOnly: "오른쪽만", error: "오류" };

/** Statuses a filter shows. */
const FILTER_SET: Record<Filter, Status[]> = {
  all: ["same", "diff", "leftOnly", "rightOnly", "error"],
  changes: ["diff", "leftOnly", "rightOnly", "error"],
  same: ["same"],
  diff: ["diff", "error"],
  leftOnly: ["leftOnly"],
  rightOnly: ["rightOnly"],
};

/** A row is shown when it matches the filter itself or holds files that do. */
export function visibleIn(f: Filter, n: Pick<CmpNode, "status" | "counts" | "hasChildren">): boolean {
  const set = FILTER_SET[f];
  if (!n.hasChildren || f === "all") return set.includes(n.status);
  // Folder: shown when files inside match (or the folder itself is one-sided / unreadable).
  return set.some((s) => n.counts[s] > 0) || (n.status !== "same" && n.status !== "diff" && set.includes(n.status));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Line text as HTML with the changed character ranges wrapped in <mark>. */
export function markedHtml(text: string, ranges?: [number, number][]): string {
  if (!ranges?.length) return esc(text);
  let out = "";
  let pos = 0;
  for (const [s, e] of ranges) {
    out += esc(text.slice(pos, s)) + "<mark>" + esc(text.slice(s, e)) + "</mark>";
    pos = e;
  }
  return out + esc(text.slice(pos));
}

/** Change blocks: runs of non-equal rows. */
export function blocksOf(rows: DiffRow[]): { start: number; end: number; kind: "c" | "d" | "i" }[] {
  const out: { start: number; end: number; kind: "c" | "d" | "i" }[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].k === "e") {
      i++;
      continue;
    }
    const start = i;
    const kinds = new Set<string>();
    while (i < rows.length && rows[i].k !== "e") kinds.add(rows[i++].k);
    out.push({ start, end: i, kind: kinds.has("c") || (kinds.has("d") && kinds.has("i")) ? "c" : (kinds.values().next().value as "d" | "i") });
  }
  return out;
}

const isDirNode = (n: CmpNode) => {
  if (n.left && n.right && n.left.isDir !== n.right.isDir) return false;
  return !!(n.left ?? n.right)?.isDir;
};

const extOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

export class CompareView {
  readonly el: HTMLElement;
  on = false;
  max = false;
  private head: HTMLElement;
  private slotsEl: HTMLElement;
  private bar: HTMLElement;
  private body: HTMLElement;
  private paths: [string, string] = ["", ""];
  private mode: "none" | "dir" | "file" = "none";
  private msg = "";

  // folder comparison
  private jobId: number | null = null;
  private running = false;
  private started = 0;
  private root: Row | null = null;
  private summary = "";
  private sel: string | null = null;
  private openRels = new Set<string>();
  private dirStale = false;
  private refreshAfterCopy = false;

  // file comparison
  private fd: FileDiff | null = null;
  private fdPaths: [string, string] = ["", ""];
  /** File view opened from a row of the folder comparison. */
  private fromDir = false;

  // jar / class comparison: both sides decompiled first (comparison settings: source only)
  /** Decompiled folders compared instead of the jars in the slots. */
  private roots: [string, string] | null = null;
  private decJobs: DecompJob[] = [];
  private decoding = false;
  /** Previous targets (a jar pair opened from a folder comparison) for the back button. */
  private history: [string, string][] = [];
  private blocks: { start: number; end: number; kind: "c" | "d" | "i" }[] = [];
  private cur = -1;
  private lineH = 20;
  private hx = 0;
  private scroller: HTMLElement | null = null;
  private inner: HTMLElement | null = null;
  private map: HTMLElement | null = null;
  private viewBox: HTMLElement | null = null;
  private drawn = "";

  constructor(private host: CompareHost) {
    this.head = h("div", { class: "qv-head" });
    this.slotsEl = h("div", { class: "cmp-slots" });
    this.bar = h("div", { class: "cmp-bar" });
    this.body = h("div", { class: "qv-body cmp-body", tabindex: "0" });
    this.el = h("div", { class: "quickview compare-view" }, this.head, this.slotsEl, this.bar, this.body);
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    this.head.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("button")) this.toggleMax();
    });
    this.body.addEventListener("keydown", (e) => this.onKey(e));
    // Dropping anywhere on an empty view fills the first free slot.
    this.body.addEventListener("dragover", (e) => {
      if (this.mode !== "none" || !isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      this.body.classList.add("drop-target");
    });
    this.body.addEventListener("dragleave", (e) => {
      if (!this.body.contains(e.relatedTarget as Node)) this.body.classList.remove("drop-target");
    });
    this.body.addEventListener("drop", (e) => {
      if (this.mode !== "none") return;
      const paths = [...dnd.paths];
      endDrag();
      this.body.classList.remove("drop-target");
      if (!paths.length) return;
      e.preventDefault();
      this.dropped(this.paths[0] ? 1 : 0, paths);
    });

    listen<{ id: number; files: number; bytes: number; current: string }>("compare-progress", (e) => {
      if (e.payload.id === this.jobId && this.running) this.renderProgress(e.payload);
    });
    listen<{ id: number; cancelled: boolean; root: CmpNode | null; error: { userMessage: string } | null; files: number; elapsedMs: number }>("compare-done", async (e) => {
      const d = e.payload;
      if (d.id !== this.jobId) return;
      this.running = false;
      if (d.error || d.cancelled || !d.root) {
        this.root = null;
        this.msg = d.error ? d.error.userMessage : "비교를 중지했습니다.";
        this.render();
        return;
      }
      this.msg = "";
      this.summary = `${(d.elapsedMs / 1000).toFixed(1)}초 · 파일 ${fmtInt(d.files)}개 비교`;
      this.root = { node: d.root, depth: -1, open: false, children: null, parent: null };
      await this.expand(this.root);
      await this.autoOpen();
      this.render();
      this.body.focus();
    });
    events.transferDone(() => {
      if (!this.on || !this.refreshAfterCopy) return;
      this.refreshAfterCopy = false;
      if (this.mode === "file") {
        this.dirStale = this.fromDir;
        this.openFiles(this.fdPaths[0], this.fdPaths[1], this.fromDir);
      } else if (this.mode === "dir") this.startDir(true);
    });
  }

  hasFocus() {
    return this.el.contains(document.activeElement);
  }

  focus() {
    this.body.focus();
  }

  toggleMax(on = !this.max) {
    if (on === this.max) return;
    this.max = on;
    this.host.onMax();
    this.renderHead();
    if (this.mode === "file") requestAnimationFrame(() => this.paintLines());
  }

  /** Set ① and/or ② (undefined keeps the slot) and compare when both are set. */
  setTargets(a?: string, b?: string) {
    if (a !== undefined) this.paths[0] = a;
    if (b !== undefined) this.paths[1] = b;
    this.renderSlots();
    if (this.paths[0] && this.paths[1]) this.run();
    else this.render();
  }

  /** Panel hidden: stop a running comparison and free the result. */
  dispose() {
    this.stop();
    if (this.jobId !== null) invoke("dir_compare_drop", { id: this.jobId }).catch(() => {});
    this.jobId = null;
    this.root = null;
    this.fd = null;
    this.mode = "none";
    this.max = false;
  }

  private stop() {
    if (this.running && this.jobId !== null) api.cancelJob(this.jobId);
    if (this.decoding) this.decJobs.forEach((j) => j.cancel());
  }

  private dropped(slot: 0 | 1, paths: string[]) {
    if (paths.length >= 2) this.setTargets(paths[0], paths[1]);
    else if (slot === 0) this.setTargets(paths[0]);
    else this.setTargets(undefined, paths[0]);
  }

  private async run() {
    const [a, b] = this.paths;
    let kinds: string[];
    try {
      kinds = await Promise.all([invoke<string>("path_kind", { path: a }), invoke<string>("path_kind", { path: b })]);
    } catch (e) {
      return toast(errMsg(e), "error");
    }
    if (kinds.includes("none")) {
      this.mode = "none";
      this.msg = `찾을 수 없습니다: ${kinds[0] === "none" ? a : b}`;
      return this.render();
    }
    if (kinds[0] !== kinds[1]) {
      this.mode = "none";
      this.msg = "폴더는 폴더끼리, 파일은 파일끼리 비교할 수 있습니다.";
      return this.render();
    }
    this.roots = null;
    if (kinds[0] === "dir") this.startDir(false);
    else if (isDecompilable(a) && isDecompilable(b)) this.compareDecompiled(a, b, false);
    else this.openFiles(a, b, false);
  }

  /** Decompile both sides (comparison settings: no comments, no build-noise files), then compare
   * the sources: folder comparison for archives, file comparison for single classes. */
  private async compareDecompiled(a: string, b: string, fromDir: boolean) {
    this.stop();
    const isClass = /\.class$/i.test(a) && /\.class$/i.test(b);
    const keepDir = fromDir && isClass;
    this.mode = keepDir ? "file" : "dir";
    if (!keepDir) {
      this.root = null;
      this.roots = null;
    }
    this.fromDir = keepDir;
    this.fd = null;
    this.msg = "";
    this.running = !keepDir;
    this.decoding = true;
    this.decJobs = [];
    this.started = Date.now();
    const prog: [DecompProgress | null, DecompProgress | null] = [null, null];
    const draw = () => {
      if (!this.decoding) return;
      const secs = ((Date.now() - this.started) / 1000).toFixed(1);
      this.body.replaceChildren(
        h(
          "div",
          { class: "sv-progress" },
          h("div", { class: "sv-big" }, "디컴파일 중"),
          h("div", {}, `① ${baseName(a)} — ${progressText(prog[0])}`),
          h("div", {}, `② ${baseName(b)} — ${progressText(prog[1])}`),
          h("div", { class: "dim" }, `${secs}초 · 비교용 설정(주석 없음, 빌드 정보 파일 제외) · Esc: 중지`),
          h("div", { class: "job-bar sv-indeterminate" }, h("div", { class: "job-fill" })),
        ),
      );
    };
    this.render();
    draw();
    let res;
    try {
      res = await Promise.all(
        [a, b].map((p, i) =>
          decompile(p, true, (x) => {
            prog[i] = x;
            draw();
          }, (j) => this.decJobs.push(j)),
        ),
      );
    } catch (e) {
      this.decoding = false;
      this.running = false;
      if (this.paths[0] !== (fromDir ? this.paths[0] : a)) return;
      this.msg = e instanceof Error ? e.message : errMsg(e);
      if (keepDir) this.mode = "file";
      return this.render();
    }
    this.decoding = false;
    this.running = false;
    if (res.some((r) => !r)) {
      this.msg = "디컴파일을 중지했습니다.";
      if (keepDir) return this.backToDir();
      return this.render();
    }
    const [ra, rb] = res as NonNullable<(typeof res)[number]>[];
    if (isClass) {
      if (!ra.out.main || !rb.out.main) {
        this.msg = "디컴파일한 소스를 찾지 못했습니다.";
        return this.render();
      }
      return this.openFiles(ra.out.main, rb.out.main, fromDir);
    }
    this.roots = [ra.out.dir, rb.out.dir];
    this.startDir(false);
  }

  // ---------------------------------------------------------------- folder comparison
  private exclude(): string[] {
    return settings.cmpExclude
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private async startDir(keepOpen: boolean) {
    this.stop();
    if (this.jobId !== null) invoke("dir_compare_drop", { id: this.jobId }).catch(() => {});
    if (!keepOpen) {
      this.openRels.clear();
      this.sel = null;
    }
    this.mode = "dir";
    this.fd = null;
    this.fromDir = false;
    this.dirStale = false;
    this.root = null;
    this.msg = "";
    this.running = true;
    this.started = Date.now();
    this.render();
    this.renderProgress({ files: 0, bytes: 0, current: this.paths[0] });
    try {
      this.jobId = await invoke<number>("dir_compare_start", {
        left: (this.roots ?? this.paths)[0],
        right: (this.roots ?? this.paths)[1],
        options: { method: settings.cmpMethod, showHidden: settings.showHidden, exclude: this.exclude() },
      });
    } catch (e) {
      this.running = false;
      this.msg = errMsg(e);
      this.render();
    }
  }

  private async load(r: Row) {
    if (r.children || !r.node.hasChildren || this.jobId === null) return;
    const kids = await invoke<CmpNode[]>("dir_compare_children", { id: this.jobId, idx: r.node.idx });
    r.children = kids.map((n) => ({ node: n, depth: r.depth + 1, open: false, children: null, parent: r }));
  }

  private async expand(r: Row) {
    await this.load(r);
    r.open = true;
    if (r.depth >= 0) this.openRels.add(r.node.rel);
  }

  private collapse(r: Row) {
    r.open = false;
    this.openRels.delete(r.node.rel);
  }

  /** After a comparison: reopen what was open before (re-compare), else open the folders with
   * differences so they are visible right away. */
  private async autoOpen() {
    if (!this.root?.children) return;
    let budget = 1500;
    let level = this.root.children;
    const reopen = this.openRels.size > 0;
    while (level.length && budget > 0) {
      const next: Row[] = [];
      const want = level.filter((r) => r.node.hasChildren && (reopen ? this.openRels.has(r.node.rel) : r.node.status !== "same" && r.node.status !== "leftOnly" && r.node.status !== "rightOnly"));
      await Promise.all(want.map((r) => this.expand(r)));
      for (const r of want) {
        budget -= r.children?.length ?? 0;
        next.push(...(r.children ?? []));
      }
      level = next;
    }
  }

  private async expandAll(r: Row | null = this.root) {
    if (!r) return;
    let level = [r];
    let budget = 20000;
    while (level.length && budget > 0) {
      const want = level.filter((x) => x.node.hasChildren && visibleIn(settings.cmpFilter, x.node));
      await Promise.all(want.map((x) => this.expand(x)));
      level = want.flatMap((x) => x.children ?? []);
      budget -= level.length;
    }
    if (budget <= 0) toast("항목이 많아 일부만 펼쳤습니다.");
    this.render();
  }

  private collapseAll() {
    const walk = (r: Row) => {
      r.children?.forEach(walk);
      if (r.depth >= 0) this.collapse(r);
    };
    if (this.root) walk(this.root);
    this.render();
  }

  // ---------------------------------------------------------------- file comparison
  private async openFiles(a: string, b: string, fromDir: boolean) {
    this.mode = "file";
    this.fromDir = fromDir;
    this.fdPaths = [a, b];
    this.fd = null;
    this.msg = "";
    this.cur = -1;
    this.hx = 0;
    this.render();
    this.body.replaceChildren(h("div", { class: "qv-msg dim" }, "비교 중…"));
    try {
      const fd = await invoke<FileDiff>("file_diff", { left: a, right: b, options: { ignoreSpace: settings.cmpIgnoreSpace, ignoreCase: settings.cmpIgnoreCase } });
      if (this.mode !== "file" || this.fdPaths[0] !== a || this.fdPaths[1] !== b) return;
      this.fd = fd;
      this.blocks = fd.kind === "text" ? blocksOf(fd.rows) : [];
    } catch (e) {
      this.msg = errMsg(e);
    }
    this.render();
    this.body.focus();
    if (this.blocks.length) this.goBlock(0);
  }

  private backToDir() {
    if (!this.fromDir) return;
    this.mode = "dir";
    this.fd = null;
    this.fromDir = false;
    if (this.dirStale) return void this.startDir(true);
    this.render();
    this.body.focus();
    requestAnimationFrame(() => this.body.querySelector(".cmp-row.sel")?.scrollIntoView({ block: "center" }));
  }

  private goBlock(i: number) {
    if (!this.blocks.length || !this.scroller) return;
    this.cur = Math.max(0, Math.min(this.blocks.length - 1, i));
    const b = this.blocks[this.cur];
    this.scroller.scrollTop = Math.max(0, b.start * this.lineH - this.scroller.clientHeight / 3);
    this.drawn = "";
    this.paintLines();
    this.renderBar();
  }

  // ---------------------------------------------------------------- rendering
  private btn(icon: string, title: string, f: () => void, label?: string, on = false, disabled = false) {
    const b = h("button", { class: (label ? "chip sm" : "icon-btn sm") + (on ? " on" : ""), title, html: icon + (label ? `<span>${label}</span>` : ""), disabled });
    b.addEventListener("click", f);
    return b;
  }

  render() {
    this.renderHead();
    this.renderSlots();
    this.renderBar();
    this.scroller = this.inner = this.map = this.viewBox = null;
    if (this.mode === "dir") {
      if (this.running) return;
      if (!this.root) return this.body.replaceChildren(h("div", { class: "qv-msg dim" }, this.msg || ""));
      return this.renderTree();
    }
    if (this.mode === "file") {
      if (this.msg) return this.body.replaceChildren(h("div", { class: "qv-msg dim" }, this.msg));
      if (this.fd) this.renderFile();
      return;
    }
    this.body.replaceChildren(
      h(
        "div",
        { class: "cmp-empty" },
        this.msg ? h("div", { class: "cmp-err" }, this.msg) : null,
        h("div", { class: "cmp-empty-ic", html: ICONS.compare }),
        h("div", { class: "cmp-empty-title" }, "비교할 폴더나 파일을 위 ① ② 칸에 끌어다 놓으세요"),
        h("div", { class: "dim" }, "파일 패널·사이드바에서 끌어 오거나 경로를 입력합니다. 두 항목을 한꺼번에 놓으면 ①②에 함께 들어갑니다."),
        h("div", { class: "dim" }, "패널에서 두 항목을 선택하고 오른쪽 클릭 → '선택한 두 항목 비교'도 됩니다."),
      ),
    );
  }

  private renderHead() {
    const r = this.root?.node;
    let title = "비교";
    let meta = "폴더(하위 폴더 포함) · 파일 내용";
    if (this.mode === "dir") {
      title = `${this.roots || this.decoding ? "jar 비교 (디컴파일한 소스)" : "폴더 비교"} — ${baseName(this.paths[0]) || this.paths[0]} ↔ ${baseName(this.paths[1]) || this.paths[1]}`;
      meta = this.running ? "비교 중…" : r ? (r.status === "same" ? "두 폴더가 같습니다 · " : "") + this.summary : this.msg;
    } else if (this.mode === "file") {
      const [a, b] = this.fdPaths;
      title = `파일 비교 — ${baseName(a)}${baseName(a) !== baseName(b) ? " ↔ " + baseName(b) : ""}`;
      const fd = this.fd;
      meta = !fd ? (this.msg ? "" : "비교 중…") : fd.identical ? "두 파일이 똑같습니다" : fd.kind === "text" ? (fd.blocks ? `차이 ${fmtInt(fd.blocks)}곳` : "내용 같음 (공백·대소문자·줄바꿈만 다름)") : "바이너리 파일 — 다름";
    }
    this.head.replaceChildren(
      h("span", { class: "qv-ic", html: ICONS.compare }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name", title }, title), h("div", { class: "qv-meta" }, meta)),
      this.running ? this.btn(ICONS.close, "비교 중지 (Esc)", () => this.stop(), "중지") : this.btn(ICONS.refresh, "다시 비교", () => this.rerun(), undefined, false, !this.paths[0] || !this.paths[1]),
      this.btn(this.max ? ICONS.restore : ICONS.maximize, this.max ? "원래 크기로 (머리글 더블클릭)" : "넓게 보기 — 파일 패널 영역 전체 (머리글 더블클릭)", () => this.toggleMax()),
      this.btn(ICONS.close, "닫기", () => this.host.onClose()),
    );
  }

  private rerun() {
    if (this.mode === "file") return void this.openFiles(this.fdPaths[0], this.fdPaths[1], this.fromDir);
    if (this.mode === "dir" && !this.roots) return void this.startDir(true);
    this.run();
  }

  private renderSlots() {
    const slot = (i: 0 | 1) => {
      const input = h("input", { class: "cmp-path", value: this.paths[i], placeholder: "여기로 폴더·파일을 끌어다 놓기 · 경로 입력", spellcheck: "false" });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const v = input.value.trim();
          if (i === 0) this.setTargets(v);
          else this.setTargets(undefined, v);
        }
        if (e.key === "Escape") {
          input.value = this.paths[i];
          this.body.focus();
        }
        e.stopPropagation();
      });
      const clear = this.btn(ICONS.close, "비우기", () => {
        this.paths[i] = "";
        this.renderSlots();
      });
      const el = h("div", { class: `cmp-slot s${i}` + (this.paths[i] ? " set" : "") }, h("span", { class: "cmp-slot-no" }, i === 0 ? "①" : "②"), h("span", { class: "cmp-slot-ic", html: ICONS.folder }), input, this.paths[i] ? clear : null);
      el.addEventListener("dragover", (e) => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        el.classList.add("drop-target");
      });
      el.addEventListener("dragleave", (e) => {
        if (!el.contains(e.relatedTarget as Node)) el.classList.remove("drop-target");
      });
      el.addEventListener("drop", (e) => {
        const paths = [...dnd.paths];
        endDrag();
        el.classList.remove("drop-target");
        if (!paths.length) return;
        e.preventDefault();
        e.stopPropagation();
        this.dropped(i, paths);
      });
      return el;
    };
    const swap = this.btn(ICONS.swap, "① ② 바꾸기", () => {
      this.paths = [this.paths[1], this.paths[0]];
      if (this.mode === "file" && this.fromDir) this.fdPaths = [this.fdPaths[1], this.fdPaths[0]];
      this.setTargets();
    });
    this.slotsEl.replaceChildren(slot(0), swap, slot(1));
  }

  private renderBar() {
    if (this.mode === "dir" && this.root && !this.running) {
      const c = this.root.node.counts;
      const all = c.same + c.diff + c.leftOnly + c.rightOnly + c.error;
      const chip = (f: Filter, label: string, n: number, cls: string) =>
        this.btn("", `${label}만 보기`, () => {
          settings.cmpFilter = f;
          saveSoon();
          this.render();
        }, `<i class="cmp-dot ${cls}"></i>${label} ${fmtInt(n)}`, settings.cmpFilter === f);
      const method = this.btn("", settings.cmpMethod === "content" ? "크기가 같으면 내용을 끝까지 비교합니다. 눌러서 '빠르게'로 바꾸기" : "크기·수정 시각만 비교합니다. 눌러서 '내용'으로 바꾸기", () => {
        settings.cmpMethod = settings.cmpMethod === "content" ? "quick" : "content";
        saveSoon();
        this.startDir(true);
      }, settings.cmpMethod === "content" ? "방법: 내용" : "방법: 크기·날짜");
      const ex = h("input", { class: "cmp-exclude", value: settings.cmpExclude, placeholder: "제외 (예: .git, *.tmp)", title: "비교에서 뺄 이름 — 쉼표로 구분, * ? 사용 가능. Enter로 다시 비교\n숨김 파일은 '숨김 파일' 설정을 따릅니다", spellcheck: "false" });
      ex.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key !== "Enter") return;
        settings.cmpExclude = ex.value;
        saveSoon();
        this.startDir(true);
      });
      const prev = this.history[this.history.length - 1];
      this.bar.replaceChildren(
        prev ? this.btn(ICONS.back, `이전 비교로: ${baseName(prev[0])} ↔ ${baseName(prev[1])}`, () => this.historyBack(), "이전 비교") : "",
        h(
          "div",
          { class: "cmp-filters" },
          chip("all", "전체", all, "all"),
          chip("changes", "변경", c.diff + c.leftOnly + c.rightOnly + c.error, "changes"),
          chip("diff", "다름", c.diff + c.error, "diff"),
          chip("leftOnly", "왼쪽만", c.leftOnly, "leftOnly"),
          chip("rightOnly", "오른쪽만", c.rightOnly, "rightOnly"),
          chip("same", "같음", c.same, "same"),
        ),
        h("span", { class: "tb-spacer" }),
        this.btn(ICONS.plus, "모두 펼치기", () => this.expandAll(), "펼치기"),
        this.btn(ICONS.minus, "모두 접기", () => this.collapseAll(), "접기"),
        method,
        ex,
      );
      this.bar.hidden = false;
      return;
    }
    if (this.mode === "file") {
      const fd = this.fd;
      const items: (HTMLElement | null)[] = [];
      if (this.fromDir) items.push(this.btn(ICONS.back, "폴더 비교로 돌아가기 (Esc)", () => this.backToDir(), "폴더 비교"));
      if (fd?.kind === "text") {
        items.push(h("span", { class: "cmp-count" }, fd.blocks ? `${this.cur >= 0 ? this.cur + 1 : "–"} / ${fmtInt(fd.blocks)}` : "차이 없음"));
        items.push(this.btn(ICONS.up, "이전 차이 (Alt+↑ · Shift+F7)", () => this.goBlock(this.cur - 1), undefined, false, !fd.blocks));
        items.push(this.btn(ICONS.down, "다음 차이 (Alt+↓ · F7)", () => this.goBlock(this.cur + 1), undefined, false, !fd.blocks));
        const opt = (label: string, key: "cmpIgnoreSpace" | "cmpIgnoreCase", title: string) =>
          this.btn("", title, () => {
            settings[key] = !settings[key];
            saveSoon();
            this.openFiles(this.fdPaths[0], this.fdPaths[1], this.fromDir);
          }, label, settings[key]);
        items.push(opt("공백 무시", "cmpIgnoreSpace", "공백·탭 차이를 무시"), opt("대소문자 무시", "cmpIgnoreCase", "대소문자 차이를 무시"));
      }
      items.push(h("span", { class: "tb-spacer" }));
      if (fd && !fd.identical) {
        const [a, b] = this.fdPaths;
        const dirOf = (p: string) => p.slice(0, Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")));
        items.push(this.btn(ICONS.forward, `왼쪽 파일로 오른쪽 덮어쓰기\n${a} → ${dirOf(b)}`, () => this.copyFile(a, b), "① → ②"));
        items.push(this.btn(ICONS.back, `오른쪽 파일로 왼쪽 덮어쓰기\n${b} → ${dirOf(a)}`, () => this.copyFile(b, a), "② → ①"));
      }
      if (fd?.kind === "text") {
        items.push(this.btn(ICONS.rename, "왼쪽 파일 vi로 편집 (F4)", () => this.host.edit(this.fdPaths[0]), "① 편집"));
        items.push(this.btn(ICONS.rename, "오른쪽 파일 vi로 편집", () => this.host.edit(this.fdPaths[1]), "② 편집"));
      }
      this.bar.replaceChildren(...items.filter((x): x is HTMLElement => !!x));
      this.bar.hidden = false;
      return;
    }
    this.bar.replaceChildren();
    this.bar.hidden = true;
  }

  /** Copy one file over its counterpart (same name in the other folder). */
  private copyFile(src: string, dst: string) {
    const dir = dst.slice(0, Math.max(dst.lastIndexOf("/"), dst.lastIndexOf("\\")));
    if (baseName(src) !== baseName(dst)) return toast("이름이 다른 파일은 덮어쓸 수 없습니다. 같은 이름의 파일끼리만 복사합니다.", "error");
    this.refreshAfterCopy = true;
    this.host.copy([src], dir).catch((e) => {
      this.refreshAfterCopy = false;
      toast(errMsg(e), "error");
    });
  }

  private renderProgress(p: { files: number; bytes: number; current: string }) {
    if (this.mode !== "dir") return;
    const secs = ((Date.now() - this.started) / 1000).toFixed(1);
    this.body.replaceChildren(
      h(
        "div",
        { class: "sv-progress" },
        h("div", { class: "sv-big" }, `${fmtInt(p.files)}개`),
        h("div", {}, `파일 비교 · 읽은 양 ${fmtSize(p.bytes)} · ${secs}초`),
        h("div", { class: "sv-current", title: p.current }, p.current),
        h("div", { class: "job-bar sv-indeterminate" }, h("div", { class: "job-fill" })),
      ),
    );
  }

  // ---------------------------------------------------------------- folder tree
  private visibleRows(): Row[] {
    const out: Row[] = [];
    const f = settings.cmpFilter;
    const walk = (r: Row) => {
      for (const c of r.children ?? []) {
        if (!visibleIn(f, c.node)) continue;
        out.push(c);
        if (c.open) walk(c);
      }
    };
    if (this.root) walk(this.root);
    return out;
  }

  private renderTree() {
    const rows = this.visibleRows();
    const head = h(
      "div",
      { class: "cmp-headrow" },
      h("span", {}, "이름"),
      h("span", {}, "비교 결과"),
      h("span", { class: "cmp-l" }, "① 크기"),
      h("span", { class: "cmp-l cmp-date" }, "① 수정한 날짜"),
      h("span", { class: "cmp-r" }, "② 크기"),
      h("span", { class: "cmp-r cmp-date" }, "② 수정한 날짜"),
    );
    const list = h("div", { class: "cmp-list" });
    for (const r of rows) list.append(this.rowEl(r));
    if (!rows.length) list.append(h("div", { class: "qv-msg dim" }, this.root?.children?.length ? "이 조건에 맞는 항목이 없습니다" : "두 폴더가 모두 비어 있습니다"));
    const legend = h(
      "div",
      { class: "cmp-legend" },
      h("span", {}, h("i", { class: "cmp-dot diff" }), "다름"),
      h("span", {}, h("i", { class: "cmp-dot leftOnly" }), "① 왼쪽에만"),
      h("span", {}, h("i", { class: "cmp-dot rightOnly" }), "② 오른쪽에만"),
      h("span", {}, h("i", { class: "cmp-dot same" }), "같음"),
      h("span", { class: "dim" }, "더블클릭: 폴더 펼치기 · 파일 내용 비교"),
    );
    this.body.replaceChildren(head, list, legend);
  }

  private sideCells(s: Side | null, other: Side | null, cls: string, dir: boolean) {
    if (!s) return [h("span", { class: `${cls} none` }, "—"), h("span", { class: `${cls} cmp-date none` }, "")];
    const newer = !dir && other && s.modified !== null && other.modified !== null && s.modified - other.modified > 2000;
    return [
      h("span", { class: cls }, dir || s.isDir ? "" : fmtSize(s.size)),
      h("span", { class: `${cls} cmp-date` + (newer ? " newer" : ""), title: newer ? "더 최근에 수정됨" : "" }, fmtDate(s.modified)),
    ];
  }

  private rowEl(r: Row) {
    const n = r.node;
    const dir = isDirNode(n);
    const c = n.counts;
    const twisty = h("span", { class: "sb-twisty" + (r.open ? " open" : "") + (n.hasChildren ? "" : " empty"), html: n.hasChildren ? ICONS.chevron : "" });
    let result: HTMLElement;
    if (dir && n.status === "diff") {
      const parts: HTMLElement[] = [];
      if (c.diff + c.error) parts.push(h("b", { class: "st-diff" }, `≠${fmtInt(c.diff + c.error)}`));
      if (c.leftOnly) parts.push(h("b", { class: "st-leftOnly" }, `①${fmtInt(c.leftOnly)}`));
      if (c.rightOnly) parts.push(h("b", { class: "st-rightOnly" }, `②${fmtInt(c.rightOnly)}`));
      result = h("span", { class: "cmp-res st-diff", title: `다른 파일 ${c.diff + c.error} · 왼쪽에만 ${c.leftOnly} · 오른쪽에만 ${c.rightOnly} · 같은 파일 ${c.same}` }, "다름 ", ...parts);
    } else {
      const label = n.status === "diff" && n.note ? n.note : n.status === "error" && n.note ? n.note : STATUS_LABEL[n.status];
      result = h("span", { class: `cmp-res st-${n.status}` }, label + (dir && n.status !== "same" && c[n.status] ? ` · 파일 ${fmtInt(c[n.status])}` : ""));
    }
    const el = h(
      "div",
      { class: `cmp-row st-${n.status}` + (this.sel === n.rel ? " sel" : ""), style: `--depth:${r.depth}`, title: [n.leftPath && "① " + n.leftPath, n.rightPath && "② " + n.rightPath].filter(Boolean).join("\n") },
      h(
        "span",
        { class: "cmp-name" },
        twisty,
        h("i", { class: `cmp-dot ${n.status}` }),
        h("span", { class: "f-ic" + (dir ? " folder" : ""), html: dir ? ICONS.folder : fileIcon(extOf(n.name)) }),
        h("span", { class: "cmp-label" }, n.name),
      ),
      result,
      ...this.sideCells(n.left, n.right, "cmp-l", dir),
      ...this.sideCells(n.right, n.left, "cmp-r", dir),
    );
    twisty.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle(r);
    });
    el.addEventListener("click", () => this.select(n.rel));
    el.addEventListener("dblclick", () => this.activateRow(r));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.select(n.rel);
      menu(e.clientX, e.clientY, this.rowMenu(r));
    });
    return el;
  }

  private select(rel: string) {
    this.sel = rel;
    this.body.querySelectorAll(".cmp-row.sel").forEach((x) => x.classList.remove("sel"));
    const rows = this.visibleRows();
    const i = rows.findIndex((r) => r.node.rel === rel);
    this.body.querySelectorAll(".cmp-row")[i]?.classList.add("sel");
  }

  private async toggle(r: Row) {
    if (!r.node.hasChildren) return;
    if (r.open) this.collapse(r);
    else await this.expand(r);
    this.render();
  }

  private activateRow(r: Row) {
    const n = r.node;
    if (isDirNode(n)) return void this.toggle(r);
    if (n.leftPath && n.rightPath && !n.left?.isDir && !n.right?.isDir) {
      if (isDecompilable(n.name)) return void this.decompiledPair(n.leftPath, n.rightPath);
      return void this.openFiles(n.leftPath, n.rightPath, true);
    }
    const p = n.leftPath ?? n.rightPath;
    if (p) this.host.reveal(p, false);
  }

  /** A jar / class pair inside a folder comparison: compare their decompiled source. */
  private decompiledPair(a: string, b: string) {
    if (/\.class$/i.test(a)) return void this.compareDecompiled(a, b, true);
    this.history.push([this.paths[0], this.paths[1]]);
    this.setTargets(a, b);
  }

  private historyBack() {
    const prev = this.history.pop();
    if (prev) this.setTargets(prev[0], prev[1]);
  }

  private rowMenu(r: Row): MenuItem[] {
    const n = r.node;
    const dir = isDirNode(n);
    const items: MenuItem[] = [];
    if (!dir && n.leftPath && n.rightPath && !n.left?.isDir && !n.right?.isDir && isDecompilable(n.name))
      items.push({ label: "디컴파일해서 소스 비교", shortcut: "Enter", icon: ICONS.java, action: () => this.decompiledPair(n.leftPath!, n.rightPath!) });
    else if (!dir && n.leftPath && n.rightPath && !n.left?.isDir && !n.right?.isDir) items.push({ label: "파일 내용 비교", shortcut: "Enter", icon: ICONS.compare, action: () => this.openFiles(n.leftPath!, n.rightPath!, true) });
    if (dir && n.hasChildren) items.push({ label: "이 폴더 아래 모두 펼치기", action: () => this.expandAll(r) });
    if (dir && n.leftPath && n.rightPath) items.push({ label: "이 폴더끼리만 비교", action: () => this.setTargets(n.leftPath!, n.rightPath!) });
    if (items.length) items.push("sep");
    // Copying makes no sense into decompiled sources (cache folders).
    const parent = this.roots ? undefined : r.parent?.node;
    if (n.leftPath && parent?.rightPath) items.push({ label: n.rightPath ? "① → ② 복사 (덮어쓰기)" : "① → ② 복사", icon: ICONS.forward, action: () => this.copyRow(n.leftPath!, parent.rightPath!) });
    if (n.rightPath && parent?.leftPath) items.push({ label: n.leftPath ? "② → ① 복사 (덮어쓰기)" : "② → ① 복사", icon: ICONS.back, action: () => this.copyRow(n.rightPath!, parent.leftPath!) });
    items.push("sep");
    if (n.leftPath) items.push({ label: "① 패널에서 보기", action: () => this.host.reveal(n.leftPath!, dir) });
    if (n.rightPath) items.push({ label: "② 패널에서 보기", action: () => this.host.reveal(n.rightPath!, dir) });
    const paths = [n.leftPath, n.rightPath].filter((p): p is string => !!p);
    items.push({ label: "경로 복사", shortcut: isMac() ? "⌘⇧C" : "Ctrl+Shift+C", action: () => api.clipboardWrite(paths.join("\n")).catch(() => {}) });
    return items;
  }

  private copyRow(src: string, destDir: string) {
    this.refreshAfterCopy = true;
    this.host.copy([src], destDir).catch((e) => {
      this.refreshAfterCopy = false;
      toast(errMsg(e), "error");
    });
  }

  // ---------------------------------------------------------------- file view
  private renderFile() {
    const fd = this.fd!;
    const [a, b] = this.fdPaths;
    const info = (t: TextInfo | null, size: number) => (t ? `${fmtSize(t.size)} · ${t.encoding}${t.eol ? " · " + t.eol : ""} · ${fmtInt(t.lines)}줄` : fmtSize(size));
    const fhead = h(
      "div",
      { class: "cmp-fhead" },
      h("div", { class: "cmp-fside s0", title: a }, h("b", {}, "① ", baseName(a)), h("small", {}, info(fd.kind === "text" ? fd.left : null, fd.kind === "binary" ? fd.leftSize : 0))),
      h("div", { class: "cmp-fside s1", title: b }, h("b", {}, "② ", baseName(b)), h("small", {}, info(fd.kind === "text" ? fd.right : null, fd.kind === "binary" ? fd.rightSize : 0))),
    );
    if (fd.kind === "binary") {
      const text = fd.identical
        ? "두 파일이 바이트 단위로 똑같습니다."
        : `바이너리(또는 20 MB 넘는) 파일이라 줄 비교는 하지 않았습니다. 처음 다른 위치: ${fd.firstDiff === null ? "-" : `${fmtInt(fd.firstDiff)} 바이트 (0x${fd.firstDiff.toString(16).toUpperCase()})`}`;
      this.body.replaceChildren(fhead, h("div", { class: "cmp-banner" + (fd.identical ? " ok" : "") }, text));
      return;
    }
    const banner = fd.identical
      ? h("div", { class: "cmp-banner ok" }, "두 파일이 똑같습니다.")
      : !fd.blocks
        ? h("div", { class: "cmp-banner ok" }, `내용은 같습니다 — ${[fd.left.encoding !== fd.right.encoding && "인코딩", fd.left.eol !== fd.right.eol && "줄바꿈", (settings.cmpIgnoreSpace || settings.cmpIgnoreCase) && "무시한 공백·대소문자"].filter(Boolean).join(", ") || "줄 끝"}만 다릅니다.`)
        : null;
    this.inner = h("div", { class: "cmp-inner", style: `height:${fd.rows.length * this.lineH}px` });
    this.scroller = h("div", { class: "cmp-scroll" }, this.inner);
    this.map = h("div", { class: "cmp-map", title: "차이 위치 — 눌러서 이동" });
    this.viewBox = h("div", { class: "cmp-view-box" });
    this.map.append(this.viewBox);
    const total = Math.max(1, fd.rows.length);
    for (const bl of this.blocks) {
      this.map.append(h("i", { class: `k-${bl.kind}`, style: `top:${(bl.start / total) * 100}%;height:max(2px, ${((bl.end - bl.start) / total) * 100}%)` }));
    }
    this.map.addEventListener("mousedown", (e) => {
      const go = (ev: MouseEvent) => {
        const rect = this.map!.getBoundingClientRect();
        const f = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        this.scroller!.scrollTop = f * this.inner!.offsetHeight - this.scroller!.clientHeight / 2;
      };
      go(e);
      const up = () => {
        removeEventListener("mousemove", go);
        removeEventListener("mouseup", up);
      };
      addEventListener("mousemove", go);
      addEventListener("mouseup", up);
      e.preventDefault();
    });
    this.scroller.addEventListener("scroll", () => this.paintLines());
    this.scroller.addEventListener(
      "wheel",
      (e) => {
        const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        if (!dx) return;
        e.preventDefault();
        this.scrollX(dx);
      },
      { passive: false },
    );
    this.body.replaceChildren(fhead, banner ?? "", h("div", { class: "cmp-fwrap" }, this.scroller, this.map));
    // Row height follows the font size.
    this.lineH = Math.max(14, Math.round(parseFloat(getComputedStyle(this.scroller).fontSize) * 1.55));
    this.inner.style.height = `${fd.rows.length * this.lineH}px`;
    this.drawn = "";
    this.paintLines();
  }

  private scrollX(dx: number) {
    this.hx = Math.max(0, this.hx + dx);
    this.scroller?.style.setProperty("--hx", `${-this.hx}px`);
  }

  /** Draw only the lines in (and near) the viewport. */
  private paintLines() {
    const fd = this.fd;
    if (!fd || fd.kind !== "text" || !this.scroller || !this.inner) return;
    const st = this.scroller.scrollTop;
    const vh = this.scroller.clientHeight || 600;
    const from = Math.max(0, Math.floor(st / this.lineH) - 30);
    const to = Math.min(fd.rows.length, Math.ceil((st + vh) / this.lineH) + 30);
    const total = Math.max(1, fd.rows.length * this.lineH);
    if (this.viewBox) {
      this.viewBox.style.top = `${(st / total) * 100}%`;
      this.viewBox.style.height = `${Math.min(100, (vh / total) * 100)}%`;
    }
    const key = `${from}:${to}:${this.cur}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const cb = this.cur >= 0 ? this.blocks[this.cur] : null;
    let html = "";
    for (let i = from; i < to; i++) {
      const r = fd.rows[i];
      const cur = cb && i >= cb.start && i < cb.end ? " cur" : "";
      const left = r.l === undefined ? `<span class="ln"></span><span class="tx fill"></span>` : `<span class="ln">${r.l}</span><span class="tx"><span class="in">${markedHtml(r.a ?? "", r.lm)}</span></span>`;
      const rt = r.k === "e" ? (r.b ?? r.a ?? "") : (r.b ?? "");
      const right = r.r === undefined ? `<span class="ln"></span><span class="tx fill"></span>` : `<span class="ln">${r.r}</span><span class="tx"><span class="in">${markedHtml(rt, r.rm)}</span></span>`;
      html += `<div class="cl k-${r.k}${cur}" style="top:${i * this.lineH}px;height:${this.lineH}px">${left}<span class="mid"></span>${right}</div>`;
    }
    this.inner.innerHTML = html;
  }

  // ---------------------------------------------------------------- keyboard
  private onKey(e: KeyboardEvent) {
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "Escape") {
      if (this.running) return stop(), this.stop();
      if (this.mode === "file" && this.fromDir) return stop(), this.backToDir();
      return;
    }
    if (this.mode === "file") return this.fileKey(e, stop);
    if (this.mode === "dir") return this.treeKey(e, stop);
  }

  private fileKey(e: KeyboardEvent, stop: () => void) {
    const s = this.scroller;
    if (!s) return;
    const next = (e.altKey && e.key === "ArrowDown") || (e.key === "F7" && !e.shiftKey) || (e.key === "F8" && !e.shiftKey);
    const prev = (e.altKey && e.key === "ArrowUp") || (e.key === "F7" && e.shiftKey) || (e.key === "F8" && e.shiftKey);
    if (next) return stop(), this.goBlock(this.cur + 1);
    if (prev) return stop(), this.goBlock(this.cur - 1);
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case "ArrowDown":
        return stop(), (s.scrollTop += this.lineH);
      case "ArrowUp":
        return stop(), (s.scrollTop -= this.lineH);
      case "PageDown":
      case " ":
        return stop(), (s.scrollTop += s.clientHeight - this.lineH);
      case "PageUp":
        return stop(), (s.scrollTop -= s.clientHeight - this.lineH);
      case "Home":
        return stop(), (s.scrollTop = 0), this.scrollX(-this.hx);
      case "End":
        return stop(), (s.scrollTop = s.scrollHeight);
      case "ArrowRight":
        return stop(), this.scrollX(40);
      case "ArrowLeft":
        return stop(), this.scrollX(-40);
      case "F4":
        return stop(), this.host.edit(this.fdPaths[0]);
    }
  }

  private async treeKey(e: KeyboardEvent, stop: () => void) {
    if (!this.root || this.running) return;
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Enter", "Home", "End", "PageDown", "PageUp"].includes(e.key) || e.ctrlKey || e.metaKey) return;
    stop();
    const rows = this.visibleRows();
    if (!rows.length) return;
    let i = rows.findIndex((r) => r.node.rel === this.sel);
    const cur = rows[i];
    const page = Math.max(1, Math.floor(this.body.clientHeight / (this.body.querySelector<HTMLElement>(".cmp-row")?.offsetHeight || 24)) - 2);
    const go = (j: number) => {
      const k = Math.max(0, Math.min(rows.length - 1, j));
      this.select(rows[k].node.rel);
      this.body.querySelectorAll(".cmp-row")[k]?.scrollIntoView({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        return go(i + 1);
      case "ArrowUp":
        return go(i < 0 ? 0 : i - 1);
      case "PageDown":
        return go(i + page);
      case "PageUp":
        return go(i - page);
      case "Home":
        return go(0);
      case "End":
        return go(rows.length - 1);
      case "ArrowRight":
        if (cur && !cur.open && cur.node.hasChildren) {
          await this.expand(cur);
          this.render();
        } else go(i + 1);
        return;
      case "ArrowLeft":
        if (cur?.open) {
          this.collapse(cur);
          this.render();
        } else if (cur?.parent && cur.parent.depth >= 0) {
          i = rows.indexOf(cur.parent);
          if (i >= 0) go(i);
        }
        return;
      case "Enter":
        if (cur) this.activateRow(cur);
        return;
    }
  }
}
