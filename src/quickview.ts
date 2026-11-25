// Quick view (Ctrl+Q): shows the active pane's cursor item in place of the other pane.
// Text (UTF-8 / EUC-KR / UTF-16), images, hex dump for binaries, folder summary with size.
import { api, errMsg, type Entry } from "./api";
import { fmtDate, fmtInt, fmtSize, h } from "./format";
import { ICONS, fileIcon, kindOf } from "./icons";
import { baseName, isRoot, join, parentOf } from "./paths";
import { settings } from "./settings";
import { highlight, isMarkdown, languageFor, renderMarkdown } from "./viewer";
import { toast } from "./dialogs";

export class QuickView {
  readonly el: HTMLElement;
  on = false;
  private head: HTMLElement;
  private body: HTMLElement;
  private seq = 0;
  private shown = "";
  private timer = 0;
  private wrap = false;
  /** Markdown files: rendered preview (false) or source (true). Kept while browsing. */
  private mdSource = false;

  /** Set by main: open a file in the built-in vi editor. */
  onEdit: ((path: string) => void) | null = null;

  constructor(private onClose: () => void) {
    this.head = h("div", { class: "qv-head" });
    this.body = h("div", { class: "qv-body", tabindex: "0" });
    this.el = h("div", { class: "quickview" }, this.head, this.body);
    // Clicks inside must not activate the pane underneath.
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
  }

  /** Show `e` (debounced so holding ↓ doesn't read every file). */
  show(e: Entry | undefined) {
    const key = e ? e.path + "|" + e.modified + "|" + e.size : "";
    if (key === this.shown) return;
    this.shown = key;
    clearTimeout(this.timer);
    const seq = ++this.seq;
    this.timer = window.setTimeout(() => this.load(e, seq), 70);
  }

  /** Force a reload of the current item (after refresh). */
  reset() {
    this.shown = "";
  }

  private header(e: Entry, meta: string[], extra: HTMLElement[] = []) {
    const close = h("button", { class: "icon-btn sm", title: "빠른 보기 닫기 (Ctrl+Q)", html: ICONS.close });
    close.addEventListener("click", this.onClose);
    this.head.replaceChildren(
      h("span", { class: "qv-ic" + (e.isDir ? " folder" : ""), html: e.isDir ? ICONS.folder : fileIcon(e.ext) }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name", title: e.path }, e.isParent ? baseName(e.path) || e.path : e.name), h("div", { class: "qv-meta" }, meta.filter(Boolean).join("  ·  "))),
      ...extra,
      close,
    );
  }

  private message(text: string, cls = "") {
    this.body.replaceChildren(h("div", { class: "qv-msg " + cls }, text));
  }

  private async load(e: Entry | undefined, seq: number) {
    this.body.scrollTop = 0;
    if (!e) {
      this.head.replaceChildren(h("div", { class: "qv-title" }, h("div", { class: "qv-name" }, "빠른 보기")));
      this.message("항목을 선택하세요");
      return;
    }
    if (e.isDir) return this.loadDir(e, seq);

    const base = [fmtSize(e.size), fmtDate(e.modified)];
    this.header(e, base);
    this.message("불러오는 중…", "dim");
    let p;
    try {
      p = await api.preview(e.path);
    } catch (err) {
      if (seq === this.seq) this.message(errMsg(err), "error");
      return;
    }
    if (seq !== this.seq) return;

    if (p.kind === "text") {
      this.showText(e, p.text, [...base, p.encoding], p.truncated, seq);
    } else if (p.kind === "image") {
      const img = h("img", { class: "qv-img fit", src: `data:${p.mime};base64,${p.data}`, alt: e.name, draggable: "false" });
      img.addEventListener("load", () => {
        if (seq === this.seq) this.header(e, [...base, `${img.naturalWidth} × ${img.naturalHeight}`]);
      });
      img.addEventListener("error", () => seq === this.seq && this.message("이 형식의 이미지는 표시할 수 없습니다.", "dim"));
      img.addEventListener("click", () => img.classList.toggle("fit"));
      img.title = "클릭: 맞춤 / 실제 크기";
      this.body.replaceChildren(h("div", { class: "qv-img-wrap" }, img));
    } else if (p.kind === "binary") {
      this.header(e, [...base, "바이너리 (16진수)"]);
      const pre = h("pre", { class: "qv-text hex" });
      pre.textContent = p.hex;
      this.body.replaceChildren(pre);
      if (p.truncated) this.body.append(h("div", { class: "qv-note" }, "앞 4KB만 표시"));
    } else {
      this.message(`파일이 너무 커서 미리 볼 수 없습니다 (${fmtSize(p.size)}).`, "dim");
    }
  }

  private showText(e: Entry, text: string, meta: string[], truncated: boolean, seq: number) {
    const lines = text ? text.split("\n").length : 0;
    const md = isMarkdown(e.ext);
    const draw = () => {
      if (seq !== this.seq) return;
      const extra: HTMLElement[] = [];
      if (this.onEdit) {
        const ed = h("button", { class: "chip sm", title: "내장 vi 편집기로 열기 (F4)" }, "편집 (vi)");
        ed.addEventListener("click", () => this.onEdit?.(e.path));
        extra.push(ed);
      }
      if (md) {
        const b = h("button", { class: "chip sm" + (this.mdSource ? " on" : ""), title: "마크다운 미리보기 / 소스 보기" }, this.mdSource ? "미리보기" : "소스 보기");
        b.addEventListener("click", () => {
          this.mdSource = !this.mdSource;
          draw();
        });
        extra.push(b);
      }
      const source = !md || this.mdSource;
      if (source) {
        const w = h("button", { class: "chip sm" + (this.wrap ? " on" : ""), title: "자동 줄바꿈 (켜면 줄 번호 숨김)" }, "줄바꿈");
        w.addEventListener("click", () => {
          this.wrap = !this.wrap;
          draw();
        });
        extra.push(w);
      }
      const lang = languageFor(e.name, e.ext);
      const hl = source ? highlight(text, lang) : null;
      this.header(e, [...meta, source ? (hl?.lang ? hl.lang : "텍스트") : "마크다운", `${lines.toLocaleString("ko-KR")}줄`], extra);
      this.body.replaceChildren(source ? this.codeView(hl!.html, lines) : this.markdownView(text, e.path));
      if (truncated) this.body.append(h("div", { class: "qv-note" }, `앞부분 ${fmtSize(text.length)}만 표시 — 전체는 F3/Enter로 열기`));
      this.body.scrollTop = 0;
    };
    draw();
  }

  private codeView(html: string, lines: number): HTMLElement {
    const code = h("pre", { class: "qv-text hljs" + (this.wrap ? " wrap" : ""), html });
    if (this.wrap) return code;
    const nums = new Array(lines);
    for (let i = 0; i < lines; i++) nums[i] = i + 1;
    const gutter = h("pre", { class: "qv-gutter", "aria-hidden": "true" }, nums.join("\n"));
    return h("div", { class: "qv-code" }, gutter, code);
  }

  private markdownView(text: string, filePath: string): HTMLElement {
    const dir = parentOf(filePath) ?? filePath;
    const view = h("div", { class: "md-body", html: renderMarkdown(text) });
    // Relative images: read through the backend (the webview can't load local files directly).
    let n = 0;
    for (const img of view.querySelectorAll("img")) {
      const remote = img.getAttribute("data-remote");
      if (remote) {
        // Never fetched (see renderMarkdown): show what it would have been instead.
        img.replaceWith(h("span", { class: "md-remote", title: remote }, `외부 이미지 차단됨 · ${img.getAttribute("alt") || remote}`));
        continue;
      }
      const src = img.getAttribute("src") ?? "";
      if (!src || src.startsWith("data:")) continue;
      img.removeAttribute("src");
      if (++n > 30) continue;
      const target = resolveRel(dir, src);
      if (!target) continue;
      api.preview(target).then((p) => {
        if (p.kind === "image") img.src = `data:${p.mime};base64,${p.data}`;
      }, () => {});
    }
    view.addEventListener("click", (ev) => {
      const a = (ev.target as HTMLElement).closest("a");
      if (!a) return;
      ev.preventDefault();
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        const id = decodeURIComponent(href.slice(1));
        view.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "start" });
      } else if (/^(https?:|mailto:)/i.test(href)) {
        api.openUrl(href).catch((err) => toast(errMsg(err), "error"));
      } else {
        const target = resolveRel(dir, href.split("#")[0]);
        if (target) api.openPath(target).catch((err) => toast(errMsg(err), "error"));
      }
    });
    return view;
  }

  /** Folder view: sort by size (largest first) once sizes are known, else by name. */
  private bySize = true;

  private async loadDir(e: Entry, seq: number) {
    const sortChip = h("button", { class: "chip sm" + (this.bySize ? " on" : ""), title: "크기순 / 이름순" }, "크기순");
    this.header(e, ["폴더", fmtDate(e.modified)], [sortChip]);
    const stats = h("div", { class: "qv-stats" });
    const total = h("div", { class: "qv-stat-v" }, "계산 중…");
    const direct = h("div", { class: "qv-stat-v" }, "…");
    stats.append(h("div", { class: "qv-stat-k" }, "전체 크기"), total, h("div", { class: "qv-stat-k" }, "바로 아래"), direct, h("div", { class: "qv-stat-k" }, "경로"), h("div", { class: "qv-stat-v path" }, e.path));
    const list = h("div", { class: "qv-list" });
    this.body.replaceChildren(stats, list);

    let items: Entry[] = [];
    let sizes: Map<string, number> | null = null; // folder name → bytes (disk usage)
    let totalBytes = 0;
    const sizeOf = (x: Entry) => (x.isDir ? sizes?.get(x.name) ?? -1 : x.size);
    const draw = () => {
      if (seq !== this.seq) return;
      const sorted = items.slice();
      if (this.bySize && sizes) sorted.sort((a, b) => sizeOf(b) - sizeOf(a) || a.name.localeCompare(b.name, "ko", { numeric: true }));
      else sorted.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, "ko", { numeric: true }) : a.isDir ? -1 : 1));
      list.replaceChildren();
      for (const x of sorted.slice(0, 300)) {
        const bytes = sizeOf(x);
        const known = !x.isDir || sizes !== null;
        const pct = known && totalBytes > 0 && bytes > 0 ? (bytes / totalBytes) * 100 : 0;
        list.append(
          h(
            "div",
            { class: "qv-item" + (x.isDir ? " dir" : "") },
            h("span", { class: "f-ic" + (x.isDir ? " folder" : " kd-" + kindOf(x.ext)), html: x.isDir ? ICONS.folder : fileIcon(x.ext) }),
            h("span", { class: "qv-item-name" }, x.name),
            h("span", { class: "qv-item-bar", title: known && totalBytes ? `${pct.toFixed(1)}%` : "" }, pct > 0 ? h("i", { style: `width:${Math.max(1, pct).toFixed(1)}%` }) : null),
            h("span", { class: "qv-item-size" + (known ? "" : " pending") }, known ? (bytes >= 0 ? fmtSize(bytes) : "-") : "…"),
          ),
        );
      }
      if (sorted.length > 300) list.append(h("div", { class: "qv-note" }, `… 외 ${fmtInt(sorted.length - 300)}개`));
    };
    sortChip.addEventListener("click", () => {
      this.bySize = !this.bySize;
      sortChip.classList.toggle("on", this.bySize);
      draw();
    });

    // Listing and sizes load in parallel; whichever finishes first is shown right away.
    const listing = api.listDir(e.path, settings.showHidden).then(
      (xs) => {
        if (seq !== this.seq) return;
        items = xs;
        const dirs = xs.filter((x) => x.isDir).length;
        direct.textContent = `폴더 ${fmtInt(dirs)} · 파일 ${fmtInt(xs.length - dirs)}`;
        draw();
      },
      (err) => {
        if (seq === this.seq) direct.textContent = errMsg(err);
      },
    );
    try {
      const s = await api.quickSize(e.path);
      await listing;
      if (seq !== this.seq || !s) return;
      totalBytes = s.total.bytes;
      sizes = new Map(s.children.map(([name, c]) => [name, c.bytes]));
      total.textContent = `${fmtSize(s.total.bytes)}  (${fmtInt(s.total.bytes)} 바이트) · 파일 ${fmtInt(s.total.files)} · 폴더 ${fmtInt(s.total.dirs)}`;
      draw();
    } catch (err) {
      if (seq === this.seq) total.textContent = errMsg(err);
    }
  }
}

/** Resolve a relative link ("./img/a.png", "../x.md", URL-encoded) against `dir`. */
function resolveRel(dir: string, href: string): string | null {
  let rel: string;
  try {
    rel = decodeURI(href.trim());
  } catch {
    rel = href.trim();
  }
  if (!rel || /^[a-z][a-z0-9+.-]*:/i.test(rel) && !/^[a-z]:[\\/]/i.test(rel)) return null;
  if (rel.startsWith("/") || /^[a-z]:[\\/]/i.test(rel)) return rel;
  let cur = dir;
  for (const part of rel.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (isRoot(cur)) return null;
      cur = parentOf(cur) ?? cur;
    } else cur = join(cur, part);
  }
  return cur;
}
