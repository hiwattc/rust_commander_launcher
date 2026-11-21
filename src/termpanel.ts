// Built-in terminal (Ctrl+T) shown in place of the other pane, like quick view.
// xterm.js <-> shell in a PTY on the Rust side (same approach as rcmux-app).
import "@xterm/xterm/css/xterm.css";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { api, errMsg } from "./api";
import { toast } from "./dialogs";
import { h } from "./format";
import { ICONS } from "./icons";
import { samePath } from "./paths";
import { settings } from "./settings";

// D2Coding (SIL OFL, bundled): Hangul is exactly two cells wide, so Korean output lines up.
const fontCss = document.createElement("style");
fontCss.textContent = `
@font-face { font-family: "D2Coding Bundled"; src: url("${new URL("./assets/fonts/D2Coding.woff2", import.meta.url)}") format("woff2"); font-weight: 400; }
@font-face { font-family: "D2Coding Bundled"; src: url("${new URL("./assets/fonts/D2CodingBold.woff2", import.meta.url)}") format("woff2"); font-weight: 700; }`;
document.head.append(fontCss);
const FONT = '"D2Coding Bundled", D2Coding, Menlo, Consolas, "Malgun Gothic", "Apple SD Gothic Neo", monospace';

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class TermPanel {
  readonly el: HTMLElement;
  on = false;
  private head: HTMLElement;
  private host: HTMLElement;
  private term: Terminal | null = null;
  private fit: FitAddon | null = null;
  private id: number | null = null;
  /** Folder the current shell was started in. */
  cwd = "";
  private shell = "";
  private exited = false;
  private resizeTimer = 0;

  /** Wide view: the terminal takes the whole file-pane area. */
  max = false;

  constructor(
    private onHide: () => void,
    private currentDir: () => string,
    private onMax: () => void,
  ) {
    this.head = h("div", { class: "qv-head term-head" });
    this.head.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("button")) this.toggleMax();
    });
    this.host = h("div", { class: "term-host" });
    this.el = h("div", { class: "quickview term-panel" }, this.head, this.host);
    this.el.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      queueMicrotask(() => this.term?.focus());
    });
    new ResizeObserver(() => this.refit()).observe(this.host);
    listen<{ id: number }>("pty-exit", (e) => {
      if (e.payload.id !== this.id) return;
      this.id = null;
      this.exited = true;
      this.term?.write("\r\n\x1b[2m[프로세스가 종료되었습니다 — Enter: 다시 시작]\x1b[0m\r\n");
      this.renderHead();
    });
  }

  get running() {
    return this.id !== null;
  }

  hasFocus() {
    return this.el.contains(document.activeElement);
  }

  focus() {
    this.term?.focus();
  }

  /** Show the panel for `dir`: reuse the session if it started there, otherwise start a new shell. */
  async open(dir: string) {
    this.ensureTerm();
    if (this.running && samePath(this.cwd, dir)) {
      this.refit();
      this.focus();
      return;
    }
    await this.start(dir);
  }

  private ensureTerm() {
    if (this.term) return;
    const term = new Terminal({
      allowProposedApi: true, // unicode11
      fontFamily: FONT,
      fontSize: settings.fontSize,
      lineHeight: 1.1,
      cursorBlink: true,
      scrollback: 5000,
      macOptionIsMeta: false,
      macOptionClickForcesSelection: true,
      theme: this.theme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.open(this.host);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      /* DOM renderer fallback */
    }
    term.onData((d) => {
      if (this.exited && d === "\r") {
        this.start(this.cwd || this.currentDir());
        return;
      }
      if (this.id !== null) invoke("pty_write", { id: this.id, data: d }).catch(() => {});
    });
    term.onBinary((d) => {
      if (this.id !== null) invoke("pty_write_binary", { id: this.id, data: Array.from(d, (c) => c.charCodeAt(0) & 0xff) }).catch(() => {});
    });
    term.onResize(({ cols, rows }) => {
      if (this.id !== null) invoke("pty_resize", { id: this.id, cols, rows }).catch(() => {});
    });
    // Ctrl+T must reach the app (hide the panel), not the shell.
    // Ctrl+T (hide) and Ctrl+Shift+Enter (wide view) must reach the app, not the shell.
    const win = !navigator.userAgent.includes("Mac");
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      // App keys: Ctrl+T hide, Ctrl+Shift+Enter wide view.
      if (ctrl && ((!e.shiftKey && e.code === "KeyT") || (e.shiftKey && e.key === "Enter"))) return false;
      // Windows Terminal style: Ctrl+C copies when text is selected (else ^C to the shell),
      // Ctrl+V / Ctrl+Shift+V paste, Ctrl+Shift+C copy. (macOS uses ⌘C/⌘V natively.)
      if (win && ctrl) {
        if (e.code === "KeyC" && (e.shiftKey || term.hasSelection())) {
          if (term.hasSelection()) api.clipboardWrite(term.getSelection()).catch(() => {});
          term.clearSelection();
          e.preventDefault();
          return false;
        }
        if (e.code === "KeyV") {
          e.preventDefault();
          api.clipboardRead().then((t) => t && term.paste(t), () => {});
          return false;
        }
      }
      return true;
    });
    this.term = term;
    this.fit = fit;
  }

  private async start(dir: string) {
    const term = this.term!;
    if (this.id !== null) {
      invoke("pty_close", { id: this.id }).catch(() => {});
      this.id = null;
    }
    this.exited = false;
    term.reset();
    this.fit?.fit();
    const out = new Channel<ArrayBuffer>();
    out.onmessage = (m) => term.write(new Uint8Array(m));
    try {
      const r = await invoke<{ id: number; shell: string }>("pty_open", {
        cwd: dir,
        shell: settings.shell.trim() || null,
        cols: term.cols,
        rows: term.rows,
        onData: out,
      });
      this.id = r.id;
      this.shell = r.shell;
      this.cwd = dir;
    } catch (e) {
      term.write(`\x1b[31m터미널을 시작하지 못했습니다:\x1b[0m ${errMsg(e)}\r\n`);
      toast(errMsg(e), "error");
    }
    this.renderHead();
    this.focus();
  }

  /** Run `program <file>` in the shell (e.g. vim), quoted for the shell in use. */
  runOn(program: string, file: string) {
    if (this.id === null) return;
    const q = /^(pwsh|powershell)/i.test(this.shell) ? `& ${program} '${file.replace(/'/g, "''")}'` : /^cmd/i.test(this.shell) ? `${program} "${file}"` : `${program} '${file.replace(/'/g, `'\\''`)}'`;
    invoke("pty_write", { id: this.id, data: q + "\r" }).catch(() => {});
    this.focus();
  }

  /** Type `cd "<dir>"` into the shell (header button). */
  cdTo(dir: string) {
    if (this.id === null) return;
    const q = /^(pwsh|powershell)/i.test(this.shell) ? `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'` : /^cmd/i.test(this.shell) ? `cd /d "${dir}"` : `cd '${dir.replace(/'/g, `'\\''`)}'`;
    invoke("pty_write", { id: this.id, data: q + "\r" }).catch(() => {});
    this.cwd = dir;
    this.renderHead();
    this.focus();
  }

  /** Kill the shell (✕ button). */
  close() {
    if (this.id !== null) invoke("pty_close", { id: this.id }).catch(() => {});
    this.id = null;
    this.cwd = "";
    this.term?.reset();
    this.onHide();
  }

  private renderHead() {
    const btn = (icon: string, title: string, f: () => void, label?: string) => {
      const b = h("button", { class: label ? "chip sm" : "icon-btn sm", title, html: icon + (label ? `<span>${label}</span>` : "") });
      b.addEventListener("click", f);
      return b;
    };
    const dir = this.currentDir();
    const cd = !samePath(dir, this.cwd) && this.running ? btn(ICONS.folder, `셸에서 ${dir} 로 이동`, () => this.cdTo(dir), "현재 폴더로 cd") : null;
    this.head.replaceChildren(
      h("span", { class: "qv-ic", html: ICONS.terminal }),
      h("div", { class: "qv-title" }, h("div", { class: "qv-name" }, `터미널 — ${this.shell || "셸"}`), h("div", { class: "qv-meta", title: this.cwd }, this.running ? this.cwd : "종료됨")),
      ...(cd ? [cd] : []),
      btn(this.max ? ICONS.restore : ICONS.maximize, this.max ? "원래 크기로 (Ctrl+Shift+Enter · 머리글 더블클릭)" : "넓게 보기 — 파일 패널 영역 전체 (Ctrl+Shift+Enter · 머리글 더블클릭)", () => this.toggleMax()),
      btn(ICONS.minus, "숨기기 (Ctrl+T) — 셸은 계속 실행", this.onHide),
      btn(ICONS.close, "터미널 종료", () => this.close()),
    );
  }

  toggleMax(on = !this.max) {
    if (on === this.max) return;
    this.max = on;
    this.onMax();
    this.renderHead();
    this.refit();
    this.focus();
  }

  /** Active pane moved: update the "cd" button. */
  folderChanged() {
    if (this.on) this.renderHead();
  }

  refit() {
    if (!this.on || !this.term) return;
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.fit?.fit(), 30);
  }

  private theme() {
    const dark = css("color-scheme") !== "light";
    const ansi = dark
      ? { black: "#1b2029", red: "#f7768e", green: "#7ee787", yellow: "#e0af68", blue: "#58a6ff", magenta: "#bb9af7", cyan: "#7dcfff", white: "#c0caf5", brightBlack: "#6b7394", brightRed: "#ff8fa3", brightGreen: "#a6f0b0", brightYellow: "#f2c88c", brightBlue: "#82bfff", brightMagenta: "#cdb4ff", brightCyan: "#a4e1ff", brightWhite: "#ffffff" }
      : { black: "#24292f", red: "#c62828", green: "#1a7f37", yellow: "#8a6100", blue: "#0969da", magenta: "#8250df", cyan: "#0e7490", white: "#57606a", brightBlack: "#6e7781", brightRed: "#d1242f", brightGreen: "#1f883d", brightYellow: "#9a6700", brightBlue: "#218bff", brightMagenta: "#a475f9", brightCyan: "#1b7c83", brightWhite: "#24292f" };
    return {
      ...ansi,
      background: css("--bg") || "#0F1419",
      foreground: css("--text") || "#E6EDF3",
      cursor: css("--accent") || "#5B9DFF",
      cursorAccent: css("--bg") || "#0F1419",
      selectionBackground: css("--cursor") || "#22314A",
    };
  }

  /** Theme / font size changed. */
  restyle() {
    if (!this.term) return;
    this.term.options.theme = this.theme();
    this.term.options.fontSize = settings.fontSize;
    this.refit();
  }
}
