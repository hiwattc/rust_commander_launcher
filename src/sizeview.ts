// Folder size analysis (TreeSize-style), shown in place of the other pane.
// The scan runs in parallel on the Rust side; folders expand lazily from the in-memory result.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errMsg } from "./api";
import { menu, toast } from "./dialogs";
import { fmtInt, fmtSize, h } from "./format";
import { ICONS, fileIcon } from "./icons";
import { baseName, parentOf } from "./paths";

interface NodeView {
  idx: number;
  name: string;
  path: string;
  size: number;
  files: number;
  dirs: number;
  ownSize: number;
  ownFiles: number;
  hasChildren: boolean;
  error: boolean;
}

interface Row {
  node: NodeView;
  depth: number;
  open: boolean;
  children: Row[] | null;
}

export interface SizeViewHost {
  onClose(): void;
  /** Open a folder (and optionally select an item) in the active pane. */
  navigate(dir: string, select?: string): void;
  /** Scan finished: folder sizes for the panes' size column. */
  sizes(dir: string, children: NodeView[]): void;
}

export class SizeView {
  readonly el: HTMLElement;
  on = false;
  private head: HTMLElement;
  private body: HTMLElement;
  private jobId: number | null = null;
  private running = false;
  private rootPath = "";
  private root: Row | null = null;
  private tab: "tree" | "top" = "tree";
  private summary = "";
  private started = 0;
  private sel: string | null = null;

  constructor(private host: SizeViewHost) {
    this.head = h("div", { class: "qv-head" });
    this.body = h("div", { class: "qv-body sv-body", tabindex: "0" });
    this.el = h("div", { class: "quickview size-view" }, this.head, this.body);
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    this.body.addEventListener("keydown", (e) => this.onKey(e));

    listen<{ id: number; files: number; dirs: number; bytes: number; current: string }>("sizescan-progress", (e) => {
      if (e.payload.id === this.jobId && this.running) this.renderProgress(e.payload);
    });
    listen<{ id: number; cancelled: boolean; root: NodeView | null; errors: number; elapsedMs: number }>("sizescan-done", async (e) => {
      const d = e.payload;
      if (d.id !== this.jobId) return;
      this.running = false;
      if (d.cancelled || !d.root) {
        this.root = null;
        this.summary = "분석을 중지했습니다.";
        this.render();
        return;
      }
      this.root = { node: d.root, depth: 0, open: false, children: null };
      this.summary = `${(d.elapsedMs / 1000).toFixed(1)}초${d.errors ? ` · 접근 불가 ${fmtInt(d.errors)}개 폴더` : ""}`;
      await this.expand(this.root);
      if (this.root.children) this.host.sizes(d.root.path, this.root.children.map((r) => r.node));
      this.sel = d.root.path;
      this.render();
      this.body.focus();
    });
  }

  async start(path: string) {
    if (this.running && this.jobId !== null) api.cancelJob(this.jobId);
    if (this.jobId !== null) invoke("size_scan_drop", { id: this.jobId }).catch(() => {});
    this.rootPath = path;
    this.root = null;
    this.tab = "tree";
    this.running = true;
    this.started = Date.now();
    this.summary = "";
    try {
      this.jobId = await invoke<number>("size_scan_start", { path });
    } catch (e) {
      this.running = false;
      toast(errMsg(e), "error");
    }
    this.render();
    this.renderProgress({ files: 0, dirs: 0, bytes: 0, current: path });
  }

  stop() {
    if (this.running && this.jobId !== null) api.cancelJob(this.jobId);
  }

  /** Panel hidden: stop a running scan and free the result. */
  dispose() {
    this.stop();
    if (this.jobId !== null) invoke("size_scan_drop", { id: this.jobId }).catch(() => {});
    this.jobId = null;
    this.root = null;
  }

  private async expand(r: Row) {
    if (!r.children && r.node.hasChildren && this.jobId !== null) {
      const kids = await invoke<NodeView[]>("size_scan_children", { id: this.jobId, idx: r.node.idx });
      r.children = kids.map((n) => ({ node: n, depth: r.depth + 1, open: false, children: null }));
    }
    r.open = true;
  }

  // ---------------------------------------------------------------- rendering
  private btn(icon: string, title: string, f: () => void, label?: string, on = false) {
    const b = h("button", { class: (label ? "chip sm" : "icon-btn sm") + (on ? " on" : ""), title, html: icon + (label ? `<span>${label}</span>` : "") });
    b.addEventListener("click", f);
    return b;
  }

  private renderHead() {
    const r = this.root?.node;
    const meta = this.running ? "분석 중…" : r ? `${fmtSize(r.size)} · 파일 ${fmtInt(r.files)} · 폴더 ${fmtInt(r.dirs)} · ${this.summary}` : this.summary;
    const extra: HTMLElement[] = [];
    if (this.running) extra.push(this.btn(ICONS.close, "분석 중지 (Esc)", () => this.stop(), "중지"));
    else {
      if (r) {
        extra.push(this.btn(ICONS.pie, "폴더 트리", () => this.setTab("tree"), "폴더", this.tab === "tree"));
        extra.push(this.btn(ICONS.documents, "가장 큰 파일 100개", () => this.setTab("top"), "큰 파일", this.tab === "top"));
      }
      extra.push(this.btn(ICONS.refresh, "다시 분석", () => this.start(this.rootPath)));
    }
    this.head.replaceChildren(
      h("span", { class: "qv-ic folder", html: ICONS.pie }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name", title: this.rootPath }, `용량 분석 — ${baseName(this.rootPath) || this.rootPath}`), h("div", { class: "qv-meta" }, meta)),
      ...extra,
      this.btn(ICONS.close, "닫기", () => this.host.onClose()),
    );
  }

  private setTab(t: "tree" | "top") {
    this.tab = t;
    this.render();
  }

  private renderProgress(p: { files: number; dirs: number; bytes: number; current: string }) {
    const secs = ((Date.now() - this.started) / 1000).toFixed(1);
    this.body.replaceChildren(
      h(
        "div",
        { class: "sv-progress" },
        h("div", { class: "sv-big" }, fmtSize(p.bytes)),
        h("div", {}, `파일 ${fmtInt(p.files)} · 폴더 ${fmtInt(p.dirs)} · ${secs}초`),
        h("div", { class: "sv-current", title: p.current }, p.current),
        h("div", { class: "job-bar sv-indeterminate" }, h("div", { class: "job-fill" })),
      ),
    );
  }

  render() {
    this.renderHead();
    if (this.running) return;
    if (!this.root) {
      this.body.replaceChildren(h("div", { class: "qv-msg dim" }, this.summary || "분석할 폴더를 고르세요"));
      return;
    }
    if (this.tab === "top") return this.renderTop();
    const total = Math.max(1, this.root.node.size);
    const frag = document.createDocumentFragment();
    const walk = (r: Row, parentSize: number) => {
      frag.append(this.rowEl(r, parentSize, total));
      if (!r.open || !r.children) return;
      if (r.node.ownFiles > 0 && r.children.length) frag.append(this.filesRow(r, total));
      for (const c of r.children) walk(c, r.node.size);
    };
    walk(this.root, this.root.node.size);
    this.body.replaceChildren(h("div", { class: "sv-headrow" }, h("span", {}, "폴더"), h("span", { title: "실제 디스크 사용량 (희소 파일은 쓴 부분만)" }, "디스크 사용"), h("span", {}, "상위 대비"), h("span", {}, "파일")), frag);
  }

  private rowEl(r: Row, parentSize: number, total: number) {
    const n = r.node;
    const pct = parentSize ? (n.size / parentSize) * 100 : 100;
    const twisty = h("span", { class: "sb-twisty" + (r.open ? " open" : "") + (n.hasChildren ? "" : " empty"), html: n.hasChildren ? ICONS.chevron : "" });
    const el = h(
      "div",
      { class: "sv-row" + (this.sel === n.path ? " sel" : "") + (n.error ? " err" : ""), style: `--depth:${r.depth}`, title: `${n.path}\n${fmtInt(n.size)} 바이트 · 전체의 ${((n.size / total) * 100).toFixed(1)}%${n.error ? "\n(일부를 읽을 수 없음)" : ""}` },
      h("span", { class: "sv-name" }, twisty, h("span", { class: "f-ic folder", html: ICONS.folder }), h("span", { class: "sv-label" }, n.name)),
      h("span", { class: "sv-size" }, fmtSize(n.size)),
      h("span", { class: "sv-bar" }, h("i", { style: `width:${Math.max(0.5, pct).toFixed(1)}%` }), h("b", {}, pct.toFixed(1) + "%")),
      h("span", { class: "sv-files" }, fmtInt(n.files)),
    );
    const toggle = async () => {
      if (!n.hasChildren) return;
      if (r.open) r.open = false;
      else await this.expand(r);
      this.render();
    };
    twisty.addEventListener("click", (e) => {
      e.stopPropagation();
      toggle();
    });
    el.addEventListener("click", () => {
      this.sel = n.path;
      this.render();
      this.host.navigate(n.path);
    });
    el.addEventListener("dblclick", toggle);
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      menu(e.clientX, e.clientY, [
        { label: "패널에서 열기", action: () => this.host.navigate(n.path) },
        { label: "이 폴더 기준으로 다시 분석", action: () => this.start(n.path) },
        { label: "경로 복사", action: () => api.clipboardWrite(n.path).catch(() => {}) },
        { label: "Finder/탐색기에서 보기", action: () => api.reveal(n.path).catch((err) => toast(errMsg(err), "error")) },
      ]);
    });
    return el;
  }

  /** "Files in this folder" line next to the sub-folders. */
  private filesRow(r: Row, total: number) {
    const n = r.node;
    const pct = n.size ? (n.ownSize / n.size) * 100 : 0;
    const el = h(
      "div",
      { class: "sv-row files", style: `--depth:${r.depth + 1}`, title: `이 폴더에 바로 있는 파일 · 전체의 ${((n.ownSize / total) * 100).toFixed(1)}%` },
      h("span", { class: "sv-name" }, h("span", { class: "sb-twisty empty" }), h("span", { class: "f-ic", html: fileIcon("") }), h("span", { class: "sv-label" }, `[파일 ${fmtInt(n.ownFiles)}개]`)),
      h("span", { class: "sv-size" }, fmtSize(n.ownSize)),
      h("span", { class: "sv-bar" }, h("i", { style: `width:${Math.max(0.5, pct).toFixed(1)}%` }), h("b", {}, pct.toFixed(1) + "%")),
      h("span", { class: "sv-files" }, fmtInt(n.ownFiles)),
    );
    el.addEventListener("click", () => this.host.navigate(n.path));
    return el;
  }

  private async renderTop() {
    if (this.jobId === null) return;
    const files = await invoke<{ size: number; path: string; logical: number }[]>("size_scan_top", { id: this.jobId });
    if (this.tab !== "top") return;
    const total = Math.max(1, this.root?.node.size ?? 1);
    const list = h("div", { class: "sv-top" });
    files.forEach((f, i) => {
      const name = baseName(f.path);
      const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
      const el = h(
        "div",
        { class: "sv-row top", title: f.path + (f.logical ? `\n디스크 사용 ${fmtSize(f.size)} · 선언된 크기 ${fmtSize(f.logical)} (희소 파일: 실제로 쓴 부분만 디스크를 차지)` : "") },
        h("span", { class: "sv-name" }, h("span", { class: "sv-rank" }, String(i + 1)), h("span", { class: "f-ic", html: fileIcon(ext) }), h("span", { class: "sv-label" }, name, f.logical ? h("span", { class: "sv-sparse" }, `선언 ${fmtSize(f.logical)} · 희소`) : null, h("small", {}, parentOf(f.path) ?? ""))),
        h("span", { class: "sv-size" }, fmtSize(f.size)),
        h("span", { class: "sv-bar" }, h("i", { style: `width:${Math.max(0.5, (f.size / total) * 100).toFixed(1)}%` }), h("b", {}, ((f.size / total) * 100).toFixed(1) + "%")),
        h("span", {}),
      );
      el.addEventListener("click", () => this.host.navigate(parentOf(f.path) ?? f.path, f.path));
      list.append(el);
    });
    if (!files.length) list.append(h("div", { class: "qv-msg dim" }, "파일이 없습니다"));
    this.body.replaceChildren(h("div", { class: "sv-headrow" }, h("span", {}, "파일 (디스크 사용 큰 순서)"), h("span", {}, "디스크 사용"), h("span", {}, "전체 대비"), h("span", {})), list);
  }

  // ---------------------------------------------------------------- keyboard
  private visibleRows(): Row[] {
    const out: Row[] = [];
    const walk = (r: Row) => {
      out.push(r);
      if (r.open && r.children) r.children.forEach(walk);
    };
    if (this.root) walk(this.root);
    return out;
  }

  private async onKey(e: KeyboardEvent) {
    if (e.key === "Escape" && this.running) {
      e.preventDefault();
      this.stop();
      return;
    }
    if (this.tab !== "tree" || !this.root) return;
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Enter"].includes(e.key)) return;
    // Handled here: keep it away from the file pane's key handler (window listener).
    e.preventDefault();
    e.stopPropagation();
    const rows = this.visibleRows();
    let i = rows.findIndex((r) => r.node.path === this.sel);
    const cur = rows[i];
    const go = (j: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, j))];
      this.sel = r.node.path;
      this.render();
      this.body.querySelector(".sv-row.sel")?.scrollIntoView({ block: "nearest" });
    };
    switch (e.key) {
      case "ArrowDown":
        go(i + 1);
        break;
      case "ArrowUp":
        go(i - 1);
        break;
      case "ArrowRight":
        if (cur && !cur.open && cur.node.hasChildren) {
          await this.expand(cur);
          this.render();
        } else go(i + 1);
        break;
      case "ArrowLeft":
        if (cur?.open) {
          cur.open = false;
          this.render();
        } else if (cur) {
          i = rows.findIndex((r) => r.children?.includes(cur));
          if (i >= 0) go(i);
        }
        break;
      case "Enter":
        if (cur) this.host.navigate(cur.node.path);
        break;
    }
  }
}
