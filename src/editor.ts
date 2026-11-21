// Built-in vi editor (F4 / right-click "vi로 편집"): CodeMirror 6 + codemirror-vim, bundled so it
// works the same on Windows (no vim installed) and on closed networks. Shown in place of the
// other pane, like quick view. Saving goes through Rust and keeps encoding / BOM / line endings.
import { invoke } from "@tauri-apps/api/core";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { cpp } from "@codemirror/lang-cpp";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { go } from "@codemirror/legacy-modes/mode/go";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { errMsg } from "./api";
import { modal, toast } from "./dialogs";
import { h, isMac } from "./format";
import { ICONS, fileIcon, kindOf } from "./icons";
import { baseName } from "./paths";
import { saveSoon, settings } from "./settings";

class NumMarker extends GutterMarker {
  constructor(readonly n: string) {
    super();
  }
  eq(o: NumMarker) {
    return o.n === this.n;
  }
  toDOM() {
    return document.createTextNode(this.n);
  }
}

/** vim's number / relativenumber. Relative numbers are redrawn when the cursor moves. */
export function numberGutter(num: boolean, rel: boolean): Extension {
  if (!rel) return num ? lineNumbers() : [];
  return gutter({
    class: "cm-lineNumbers cm-relNumbers",
    lineMarker(view, line) {
      const cur = view.state.doc.lineAt(view.state.selection.main.head).number;
      const n = view.state.doc.lineAt(line.from).number;
      return new NumMarker(n === cur ? (num ? String(n) : "0") : String(Math.abs(n - cur)));
    },
    lineMarkerChange: (u) => u.selectionSet || u.docChanged,
    initialSpacer: (view) => new NumMarker(String(view.state.doc.lines)),
    updateSpacer: (_s, u) => new NumMarker(String(u.state.doc.lines)),
  });
}

interface Meta {
  encoding: string;
  bom: boolean;
  eol: string;
  mtime: number;
  readonly: boolean;
}

function language(name: string, ext: string): { ext: Extension; label: string } | null {
  const n = name.toLowerCase();
  const legacy = (m: Parameters<typeof StreamLanguage.define>[0], label: string) => ({ ext: StreamLanguage.define(m), label });
  if (n === "dockerfile") return legacy(dockerFile, "Dockerfile");
  if (n === "makefile" || [".bashrc", ".zshrc", ".profile"].includes(n)) return legacy(shell, "Shell");
  switch (ext) {
    case "js": case "mjs": case "cjs": return { ext: javascript(), label: "JavaScript" };
    case "jsx": return { ext: javascript({ jsx: true }), label: "JSX" };
    case "ts": case "mts": case "cts": return { ext: javascript({ typescript: true }), label: "TypeScript" };
    case "tsx": return { ext: javascript({ typescript: true, jsx: true }), label: "TSX" };
    case "rs": return { ext: rust(), label: "Rust" };
    case "py": case "pyw": return { ext: python(), label: "Python" };
    case "json": case "jsonc": return { ext: json(), label: "JSON" };
    case "md": case "markdown": return { ext: markdown(), label: "Markdown" };
    case "html": case "htm": case "vue": return { ext: html(), label: "HTML" };
    case "css": case "scss": case "less": return { ext: css(), label: "CSS" };
    case "java": case "kt": case "kts": case "gradle": return { ext: java(), label: ext === "java" ? "Java" : "Kotlin" };
    case "c": case "h": case "cpp": case "cc": case "cxx": case "hpp": case "cs": return { ext: cpp(), label: "C/C++" };
    case "sql": return { ext: sql(), label: "SQL" };
    case "xml": case "svg": case "xaml": case "plist": case "csproj": return { ext: xml(), label: "XML" };
    case "yaml": case "yml": return { ext: yaml(), label: "YAML" };
    case "toml": return legacy(toml, "TOML");
    case "sh": case "bash": case "zsh": return legacy(shell, "Shell");
    case "ps1": case "psm1": return legacy(powerShell, "PowerShell");
    case "go": return legacy(go, "Go");
    case "lua": return legacy(lua, "Lua");
    case "rb": return legacy(ruby, "Ruby");
    case "swift": return legacy(swift, "Swift");
    case "properties": case "ini": case "cfg": case "conf": case "env": return legacy(properties, "Properties");
  }
  return null;
}

// Colours from the app theme (themes.ts --syn-* tokens) so the editor follows theme changes.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.heading], color: "var(--syn-title)", fontWeight: "500" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: [t.propertyName, t.attributeName, t.labelName], color: "var(--syn-attr)" },
  { tag: [t.meta, t.tagName, t.processingInstruction, t.link, t.url], color: "var(--syn-meta)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.deleted, color: "var(--syn-deletion)" },
  { tag: t.inserted, color: "var(--syn-addition)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--text)", fontSize: "var(--fs)" },
  ".cm-scroller": { fontFamily: '"D2Coding Bundled", "JetBrains Mono", Menlo, Consolas, "Malgun Gothic", monospace', lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--text-subtle)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "var(--list-alt)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--hover)", color: "var(--text)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--cursor) !important" },
  ".cm-fat-cursor": { background: "var(--accent) !important", color: "var(--bg) !important" },
  "&:not(.cm-focused) .cm-fat-cursor": { background: "none !important", outline: "1px solid var(--accent)" },
  ".cm-searchMatch": { backgroundColor: "var(--match-bg)", outline: "1px solid var(--match)" },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-bg)" },
  ".cm-matchingBracket": { backgroundColor: "var(--accent-bg)", outline: "1px solid var(--accent)" },
  ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--text)" },
  ".cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-vim-panel input, .cm-panel input": { color: "var(--text)", background: "transparent", fontFamily: "inherit" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--control)", border: "none", color: "var(--text-muted)" },
});

export interface EditorHost {
  onHide(): void;
  onMax(): void;
  /** File saved: refresh panes showing its folder. */
  saved(path: string): void;
}

export class Editor {
  readonly el: HTMLElement;
  on = false;
  max = false;
  path = "";
  private head: HTMLElement;
  private host: HTMLElement;
  private status: HTMLElement;
  private view: EditorView | null = null;
  private meta: Meta | null = null;
  private saved = "";
  private mode = "normal";
  private langLabel = "텍스트";
  private vimC = new Compartment();
  private langC = new Compartment();
  private wrapC = new Compartment();
  private roC = new Compartment();
  private numC = new Compartment();

  constructor(private hostApp: EditorHost) {
    this.head = h("div", { class: "qv-head ed-head" });
    this.host = h("div", { class: "ed-host" });
    this.status = h("div", { class: "ed-status" });
    this.el = h("div", { class: "quickview editor-panel" }, this.head, this.host, this.status);
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    this.head.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("button")) this.toggleMax();
    });
    defineExCommands();
  }

  get dirty() {
    return !!this.view && this.view.state.doc.toString() !== this.saved;
  }

  hasFocus() {
    return this.el.contains(document.activeElement);
  }

  focus() {
    this.view?.focus();
  }

  /** Open `path`; asks first when the current file has unsaved changes. Returns false if cancelled. */
  async open(path: string): Promise<boolean> {
    if (this.view && path !== this.path && !(await this.confirmLeave())) return false;
    if (this.view && path === this.path) {
      this.focus();
      return true;
    }
    let r: { text: string; meta: Meta };
    try {
      r = await invoke<{ text: string; meta: Meta }>("text_read", { path });
    } catch (e) {
      toast(errMsg(e), "error");
      return false;
    }
    this.path = path;
    this.meta = r.meta;
    this.saved = r.text;
    const name = baseName(path);
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    const lang = language(name, ext);
    this.langLabel = lang?.label ?? "텍스트";
    const state = EditorState.create({
      doc: r.text,
      extensions: [
        this.vimC.of(settings.editorVim ? vim({ status: true }) : []),
        this.numC.of(numberGutter(settings.editorNumber, settings.editorRelative)),
        highlightActiveLineGutter(),
        foldGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        rectangularSelection(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: false }),
        syntaxHighlighting(highlight),
        this.langC.of(lang?.ext ?? []),
        this.wrapC.of(settings.editorWrap ? EditorView.lineWrapping : []),
        this.roC.of(EditorState.readOnly.of(r.meta.readonly)),
        keymap.of([
          { key: "Mod-s", run: () => (this.save(), true) },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          ...foldKeymap,
        ]),
        theme,
        EditorView.updateListener.of((u) => {
          if (u.docChanged || u.selectionSet) this.renderStatus();
          if (u.docChanged) this.renderHead();
        }),
      ],
    });
    this.view?.destroy();
    this.view = new EditorView({ state, parent: this.host });
    (this.view as EditorView & { _ftEditor?: Editor })._ftEditor = this;
    const cm = getCM(this.view);
    cm?.on("vim-mode-change", (e: { mode: string; subMode?: string }) => {
      this.mode = e.subMode ? `${e.mode} ${e.subMode}` : e.mode;
      this.renderStatus();
    });
    this.mode = "normal";
    this.renderHead();
    this.renderStatus();
    this.focus();
    return true;
  }

  async save(force = false): Promise<boolean> {
    if (!this.view || !this.meta) return false;
    if (this.meta.readonly) {
      toast("읽기 전용 파일입니다.", "error");
      return false;
    }
    const text = this.view.state.doc.toString();
    try {
      this.meta = await invoke<Meta>("text_write", { path: this.path, text, meta: this.meta, force });
      this.saved = text;
      this.renderHead();
      this.renderStatus();
      toast(`저장: ${baseName(this.path)}`, "ok", 1200);
      this.hostApp.saved(this.path);
      return true;
    } catch (e) {
      const msg = errMsg(e);
      if (msg.startsWith("CONFLICT")) {
        const v = await modal<string>({
          title: "파일이 바뀌었습니다",
          body: "편집하는 동안 다른 프로그램이 이 파일을 바꿨습니다. 내 변경으로 덮어쓸까요?",
          buttons: [
            { label: "취소", value: "cancel" },
            { label: "덮어쓰기", value: "force", danger: true, primary: true },
          ],
        });
        if (v === "force") return this.save(true);
        this.focus();
        return false;
      }
      toast(msg, "error");
      return false;
    }
  }

  /** Unsaved changes: save / discard / cancel. */
  async confirmLeave(): Promise<boolean> {
    if (!this.dirty) return true;
    const v = await modal<string>({
      title: "저장하지 않은 변경",
      body: `'${baseName(this.path)}'에 저장하지 않은 변경이 있습니다.`,
      buttons: [
        { label: "취소", value: "cancel" },
        { label: "저장하지 않음", value: "discard", danger: true },
        { label: "저장", value: "save", primary: true },
      ],
    });
    if (v === "save") return this.save();
    if (v === "discard") {
      this.saved = this.view?.state.doc.toString() ?? "";
      return true;
    }
    this.focus();
    return false;
  }

  /** Close the panel (asks about unsaved changes). `force` = :q! */
  async close(force = false) {
    if (!force && !(await this.confirmLeave())) return;
    this.view?.destroy();
    this.view = null;
    this.path = "";
    this.hostApp.onHide();
  }

  toggleMax(on = !this.max) {
    this.max = on;
    this.hostApp.onMax();
    this.renderHead();
    this.focus();
  }

  private renderHead() {
    const btn = (icon: string, title: string, f: () => void, label?: string, on = false) => {
      const b = h("button", { class: (label ? "chip sm" : "icon-btn sm") + (on ? " on" : ""), title, html: icon + (label ? `<span>${label}</span>` : "") });
      b.addEventListener("click", f);
      return b;
    };
    const name = baseName(this.path);
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    const M = isMac() ? "⌘" : "Ctrl+";
    this.head.replaceChildren(
      h("span", { class: "qv-ic f-ic kd-" + kindOf(ext), html: fileIcon(ext) }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name", title: this.path }, (this.dirty ? "● " : "") + name), h("div", { class: "qv-meta" }, this.path)),
      btn(ICONS.keyboard, "vi 키 바인딩 켜기/끄기", () => this.setVim(!settings.editorVim), "vi", settings.editorVim),
      btn(ICONS.lineNo, "줄 번호: 번호 → 상대 번호 → 끔 (:set nu / rnu / nonu)", () => this.cycleNumbers(), settings.editorRelative ? "상대 번호" : "줄 번호", settings.editorNumber || settings.editorRelative),
      btn(ICONS.rename, "자동 줄바꿈", () => this.setWrap(!settings.editorWrap), "줄바꿈", settings.editorWrap),
      btn(ICONS.newFile, `저장 (:w · ${M}S)`, () => this.save(), "저장"),
      btn(this.max ? ICONS.restore : ICONS.maximize, "넓게 보기 (머리글 더블클릭)", () => this.toggleMax()),
      btn(ICONS.close, "닫기 (:q)", () => this.close()),
    );
  }

  private renderStatus() {
    if (!this.view || !this.meta) return;
    const st = this.view.state;
    const pos = st.selection.main.head;
    const line = st.doc.lineAt(pos);
    const mode = settings.editorVim ? this.mode.toUpperCase() : "편집";
    this.status.replaceChildren(
      h("span", { class: "ed-mode m-" + this.mode.split(" ")[0] }, mode),
      h("span", { class: "ed-pos" }, `${line.number}:${pos - line.from + 1}`),
      h("span", {}, `${st.doc.lines.toLocaleString("ko-KR")}줄`),
      h("span", { class: "tb-spacer" }),
      this.meta.readonly ? h("span", { class: "ed-ro" }, "읽기 전용") : "",
      h("span", {}, this.langLabel),
      h("span", {}, this.meta.encoding + (this.meta.bom ? " BOM" : "")),
      h("span", {}, this.meta.eol === "\r\n" ? "CRLF" : "LF"),
      this.dirty ? h("span", { class: "ed-dirty" }, "수정됨") : "",
    );
  }

  private setVim(on: boolean) {
    settings.editorVim = on;
    saveSoon();
    this.view?.dispatch({ effects: this.vimC.reconfigure(on ? vim({ status: true }) : []) });
    if (on && this.view) {
      getCM(this.view)?.on("vim-mode-change", (e: { mode: string; subMode?: string }) => {
        this.mode = e.subMode ? `${e.mode} ${e.subMode}` : e.mode;
        this.renderStatus();
      });
    }
    this.mode = "normal";
    this.renderHead();
    this.renderStatus();
    this.focus();
  }

  /** Line number gutter; `undefined` keeps the current value. */
  setNumbers(num?: boolean, rel?: boolean) {
    settings.editorNumber = num ?? settings.editorNumber;
    settings.editorRelative = rel ?? settings.editorRelative;
    saveSoon();
    this.view?.dispatch({ effects: this.numC.reconfigure(numberGutter(settings.editorNumber, settings.editorRelative)) });
    this.renderHead();
  }

  private cycleNumbers() {
    const { editorNumber: n, editorRelative: r } = settings;
    if (n && !r) this.setNumbers(true, true);
    else if (r) this.setNumbers(false, false);
    else this.setNumbers(true, false);
    this.focus();
  }

  private setWrap(on: boolean) {
    settings.editorWrap = on;
    saveSoon();
    this.view?.dispatch({ effects: this.wrapC.reconfigure(on ? EditorView.lineWrapping : []) });
    this.renderHead();
    this.focus();
  }
}

/** :w :q :q! :wq :x — routed to the Editor that owns the CodeMirror view. */
let exDefined = false;
export function defineExCommands() {
  if (exDefined) return;
  exDefined = true;
  type CM = { cm6: EditorView };
  const ed = (cm: CM) => (cm.cm6 as EditorView & { _ftEditor?: Editor })._ftEditor;
  const bang = (p: { argString?: string }) => (p.argString ?? "").trim().startsWith("!");
  Vim.defineEx("write", "w", (cm: CM, p: { argString?: string }) => ed(cm)?.save(bang(p)));
  Vim.defineEx("update", "up", (cm: CM) => {
    const e = ed(cm);
    if (e?.dirty) e.save();
  });
  Vim.defineEx("quit", "q", (cm: CM, p: { argString?: string }) => {
    const e = ed(cm);
    if (!e) return;
    if (e.dirty && !bang(p)) {
      toast("저장하지 않은 변경이 있습니다 — :wq 저장 후 닫기, :q! 버리고 닫기", "error", 3500);
      return;
    }
    e.close(true);
  });
  const saveQuit = async (cm: CM) => {
    const e = ed(cm);
    if (e && (!e.dirty || (await e.save()))) e.close(true);
  };
  Vim.defineEx("wq", "wq", saveQuit);
  Vim.defineEx("xit", "x", saveQuit);
  // :set nu / nonu / nu! / rnu / nornu / nu? — setOption calls back once globally (cm undefined)
  // and once for the editor; reads come as value === undefined.
  const opt = (key: "editorNumber" | "editorRelative") => (value?: boolean, cm?: CM) => {
    if (value === undefined) return settings[key];
    const e = cm && ed(cm);
    if (e) e.setNumbers(key === "editorNumber" ? value : undefined, key === "editorRelative" ? value : undefined);
  };
  Vim.defineOption("number", true, "boolean", ["nu"], opt("editorNumber"));
  Vim.defineOption("relativenumber", false, "boolean", ["rnu"], opt("editorRelative"));
}
