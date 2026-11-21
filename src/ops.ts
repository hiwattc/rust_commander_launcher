// File operation flows: dialogs → Rust commands → refresh. Copy/move run as background jobs.
import { api, errMsg, events, type Conflict, type Entry, type Op, type Progress, type TransferDone } from "./api";
import { confirm, modal, prompt, toast } from "./dialogs";
import { fmtInt, fmtSize, h } from "./format";
import type { Pane } from "./pane";
import { baseName, isInside, parentOf, samePath, stemLength } from "./paths";
import { settings } from "./settings";

export interface OpsHost {
  active: Pane;
  other: Pane | null;
  panes: Pane[];
  /** A folder changed: refresh panes and tree nodes that show it. */
  changed(dir: string, select?: string[]): void;
}

const VALID = (v: string) => {
  const n = v.trim();
  if (!n) return "이름을 입력하세요.";
  if (n === "." || n === "..") return "'.' 이나 '..' 은 쓸 수 없습니다.";
  if (/[\\/:*?"<>|]/.test(n)) return '이름에 \\ / : * ? " < > | 는 쓸 수 없습니다.';
  return null;
};

const label = (es: { name: string }[]) => (es.length === 1 ? `'${es[0].name}'` : `${fmtInt(es.length)}개 항목`);

function dirOf(p: Pane): string | null {
  return p.tab.kind === "dir" ? p.path : null;
}

export class Ops {
  clipboard: { paths: string[]; op: Op } | null = null;
  private jobs = new Map<number, { el: HTMLElement; op: Op; sources: string[]; dest: string }>();
  private host!: OpsHost;
  private dock: HTMLElement;
  onClipboard: () => void = () => {};

  constructor() {
    this.dock = h("div", { class: "jobs" });
    document.body.append(this.dock);
    events.progress((p) => this.onProgress(p));
    events.transferDone((d) => this.onDone(d));
  }

  bind(host: OpsHost) {
    this.host = host;
  }

  // ---------------------------------------------------------------- create / rename
  async newFolder() {
    const p = this.host.active;
    const dir = dirOf(p);
    if (!dir) return toast("검색 결과에서는 만들 수 없습니다.", "error");
    const name = await prompt("새 폴더", `위치: ${dir}`, "새 폴더", { okLabel: "만들기", validate: VALID });
    if (name === null) return;
    try {
      const e = await api.createDir(dir, name);
      this.host.changed(dir, [e.path]);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  async newFile() {
    const p = this.host.active;
    const dir = dirOf(p);
    if (!dir) return toast("검색 결과에서는 만들 수 없습니다.", "error");
    const name = await prompt("새 파일", `위치: ${dir}`, "새 파일.txt", { select: [0, 4], okLabel: "만들기", validate: VALID });
    if (name === null) return;
    try {
      const e = await api.createFile(dir, name);
      this.host.changed(dir, [e.path]);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  async rename() {
    const p = this.host.active;
    const sel = p.tab.marked.size === 1 ? p.selection() : [p.cursorEntry()].filter((e): e is Entry => !!e && !e.isParent);
    const e = sel[0];
    if (!e) return;
    const name = await prompt("이름 바꾸기", e.path, e.name, { select: [0, stemLength(e.name, e.isDir)], okLabel: "바꾸기", validate: VALID });
    if (name === null || name === e.name) return;
    try {
      const r = await api.rename(e.path, name);
      const dir = parentOf(e.path)!;
      if (p.tab.kind === "search") {
        Object.assign(e, r);
        p.rebuild(p.tab);
        p.render();
      }
      this.host.changed(dir, [r.path]);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  // ---------------------------------------------------------------- delete
  async delete(permanent = false) {
    const p = this.host.active;
    const sel = p.selection();
    if (!sel.length) return;
    const trash = settings.useTrash && !permanent;
    if (!trash || settings.confirmDelete) {
      const list = h("div", { class: "confirm-list" });
      for (const e of sel.slice(0, 8)) list.append(h("div", {}, (e.isDir ? "📁 " : "") + e.name));
      if (sel.length > 8) list.append(h("div", { class: "muted" }, `… 외 ${fmtInt(sel.length - 8)}개`));
      const msg = h("div", {}, h("p", {}, trash ? `${label(sel)}을(를) 휴지통으로 보낼까요?` : `${label(sel)}을(를) 영구 삭제합니다. 되돌릴 수 없습니다.`), list);
      if (!(await confirm(trash ? "휴지통으로 보내기" : "영구 삭제", msg, trash ? "휴지통으로" : "영구 삭제", !trash))) return;
    }
    const paths = sel.map((e) => e.path);
    try {
      await api.delete(paths, trash);
      if (p.tab.kind === "search") {
        const gone = new Set(paths);
        p.tab.entries = p.tab.entries.filter((e) => !gone.has(e.path));
        p.tab.marked.clear();
        p.rebuild(p.tab);
        p.render();
      }
      const dirs = new Set(paths.map((x) => parentOf(x) ?? x));
      dirs.forEach((d) => this.host.changed(d));
      toast(`${label(sel)} ${trash ? "휴지통으로 보냄" : "삭제됨"}`, "ok", 2000);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  // ---------------------------------------------------------------- copy / move
  /** F5 / F6: to the other pane's folder, with an editable destination. */
  async toOther(op: Op) {
    const p = this.host.active;
    const sel = p.selection();
    if (!sel.length) return;
    const other = this.host.other;
    const initial = other && dirOf(other) ? other.path : p.tab.kind === "dir" ? p.path : "";
    const verb = op === "copy" ? "복사" : "이동";
    const input = h("input", { class: "input", type: "text", spellcheck: "false" });
    input.value = initial;
    const body = h("div", { class: "field" }, h("label", {}, `${label(sel)}을(를) 다음 폴더로 ${verb}:`), input);
    const ok = await modal<boolean>({
      title: verb,
      body,
      focus: input,
      buttons: [
        { label: "취소", value: false },
        { label: verb, value: true, primary: true },
      ],
    });
    if (!ok) return;
    try {
      const r = await api.resolvePath(input.value, p.path);
      await this.transfer(op, sel.map((e) => e.path), r.dir);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  async transfer(op: Op, sources: string[], dest: string) {
    sources = sources.filter((s) => !(op === "move" && samePath(parentOf(s) ?? "", dest)));
    if (!sources.length) return;
    for (const s of sources) {
      if (isInside(dest, s)) return toast(`'${baseName(s)}' 폴더를 자기 자신 안으로 ${op === "copy" ? "복사" : "이동"}할 수 없습니다.`, "error");
    }
    let policy: Conflict = "rename";
    const conflicts = await api.conflicts(sources, dest);
    if (conflicts.length) {
      const names = h("div", { class: "confirm-list" });
      for (const n of conflicts.slice(0, 8)) names.append(h("div", {}, n));
      if (conflicts.length > 8) names.append(h("div", { class: "muted" }, `… 외 ${fmtInt(conflicts.length - 8)}개`));
      const v = await modal<Conflict>({
        title: "같은 이름이 있습니다",
        body: h("div", {}, h("p", {}, `대상 폴더에 같은 이름이 ${fmtInt(conflicts.length)}개 있습니다. 어떻게 할까요?`), names, h("p", { class: "muted" }, "덮어쓰기: 파일은 교체하고 폴더는 합칩니다.")),
        buttons: [
          { label: "취소", value: null as unknown as Conflict },
          { label: "건너뛰기", value: "skip" },
          { label: "둘 다 유지", value: "rename" },
          { label: "덮어쓰기", value: "overwrite", danger: true, primary: true },
        ],
      });
      if (!v) return;
      policy = v;
    }
    const id = await api.startTransfer(op, sources, dest, policy);
    this.addJob(id, op, sources, dest);
  }

  private addJob(id: number, op: Op, sources: string[], dest: string) {
    const cancel = h("button", { class: "link-btn" }, "취소");
    cancel.addEventListener("click", () => api.cancelJob(id));
    const el = h(
      "div",
      { class: "job" },
      h("div", { class: "job-title" }, h("span", {}, `${op === "copy" ? "복사" : "이동"}: ${sources.length === 1 ? baseName(sources[0]) : `${fmtInt(sources.length)}개 항목`} → ${baseName(dest) || dest}`), cancel),
      h("div", { class: "job-bar" }, h("div", { class: "job-fill" })),
      h("div", { class: "job-info" }, "준비 중…"),
    );
    this.dock.append(el);
    this.jobs.set(id, { el, op, sources, dest });
  }

  private onProgress(p: Progress) {
    const j = this.jobs.get(p.jobId);
    if (!j) return;
    const pct = p.totalBytes ? (p.doneBytes / p.totalBytes) * 100 : p.totalFiles ? (p.doneFiles / p.totalFiles) * 100 : 0;
    (j.el.querySelector(".job-fill") as HTMLElement).style.width = Math.min(100, pct).toFixed(1) + "%";
    j.el.querySelector(".job-info")!.textContent = `${fmtInt(p.doneFiles)}/${fmtInt(p.totalFiles)}개 · ${fmtSize(p.doneBytes)}/${fmtSize(p.totalBytes)}${p.current ? " · " + baseName(p.current) : ""}`;
  }

  private onDone(d: TransferDone) {
    const j = this.jobs.get(d.jobId);
    j?.el.remove();
    this.jobs.delete(d.jobId);
    const verb = d.op === "copy" ? "복사" : "이동";
    if (d.cancelled) toast(`${verb} 취소됨 (${fmtInt(d.doneFiles)}개 완료)`);
    else if (d.errors.length) {
      toast(`${verb} 중 오류 ${d.errors.length}건: ${d.errors[0].userMessage}${d.errors.length > 1 ? " 외" : ""}`, "error");
      console.error(d.errors);
    } else toast(`${verb} 완료: ${fmtInt(d.doneFiles)}개${d.skipped ? `, 건너뜀 ${fmtInt(d.skipped)}개` : ""}`, "ok", 2500);
    this.host.changed(d.dest, d.created);
    if (d.op === "move" && j) new Set(j.sources.map((s) => parentOf(s) ?? s)).forEach((s) => this.host.changed(s));
  }

  get busy() {
    return this.jobs.size > 0;
  }

  // ---------------------------------------------------------------- clipboard
  clip(op: Op) {
    const sel = this.host.active.selection();
    if (!sel.length) return;
    this.clipboard = { paths: sel.map((e) => e.path), op };
    toast(`${label(sel)} ${op === "copy" ? "복사" : "잘라내기"} — 붙여넣기 Ctrl+V`, "info", 1800);
    this.onClipboard();
  }

  async paste() {
    const c = this.clipboard;
    const dir = dirOf(this.host.active);
    if (!c || !dir) return;
    await this.transfer(c.op, c.paths, dir);
    if (c.op === "move") {
      this.clipboard = null;
      this.onClipboard();
    }
  }

  async copyPaths() {
    const sel = this.host.active.selection();
    const text = (sel.length ? sel.map((e) => e.path) : [this.host.active.path]).join("\n");
    try {
      await api.clipboardWrite(text);
      toast("경로를 클립보드에 복사했습니다.", "ok", 1500);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  }

  // ---------------------------------------------------------------- open / info
  async open(e: Entry) {
    try {
      await api.openPath(e.path);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  async reveal(e: Entry) {
    try {
      await api.reveal(e.path);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  /** Open a terminal in `dir` (folder) — files use their parent folder. */
  async terminalAt(e?: Entry) {
    const p = this.host.active;
    const dir = e ? (e.isDir ? e.path : parentOf(e.path)) : p.tab.kind === "dir" ? p.path : null;
    if (!dir) return;
    try {
      await api.openTerminal(dir, settings.terminal.trim() || null);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  }

  async properties(e: Entry) {
    const rows: [string, string][] = [
      ["이름", e.name],
      ["위치", parentOf(e.path) ?? e.path],
      ["종류", e.isDir ? "폴더" : e.ext ? `${e.ext.toUpperCase()} 파일` : "파일"],
      ["크기", e.isDir ? "계산 중…" : `${fmtSize(e.size)} (${fmtInt(e.size)} 바이트)`],
      ["수정한 날짜", e.modified ? new Date(e.modified).toLocaleString("ko-KR") : "-"],
      ["속성", [e.readonly ? "읽기 전용" : "", e.isHidden ? "숨김" : "", e.isSymlink ? "바로가기(링크)" : ""].filter(Boolean).join(", ") || "-"],
    ];
    const table = h("div", { class: "props" });
    const cells: HTMLElement[] = [];
    for (const [k, v] of rows) {
      const val = h("div", { class: "prop-v" }, v);
      cells.push(val);
      table.append(h("div", { class: "prop-k" }, k), val);
    }
    if (e.isDir) {
      api.dirSize(e.path).then(
        (s) => (cells[3].textContent = `${fmtSize(s.bytes)} (${fmtInt(s.bytes)} 바이트) · 파일 ${fmtInt(s.files)}, 폴더 ${fmtInt(s.dirs)}`),
        () => (cells[3].textContent = "-"),
      );
    }
    await modal({ title: "속성", body: table, buttons: [{ label: "닫기", value: true, primary: true }], wide: true });
  }

  /** Mark by pattern (+ / -). */
  async markPattern(on: boolean) {
    const v = await prompt(on ? "패턴으로 선택" : "패턴으로 선택 해제", "와일드카드 (*, ?)", on ? "*.*" : "*", { okLabel: on ? "선택" : "해제" });
    if (v) this.host.active.markMatching(v.replace(/^\*\.\*$/, "*"), on);
  }
}
