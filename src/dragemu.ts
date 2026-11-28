// Pointer-driven drag & drop for the file lists, so a drag can leave the window as a real OS
// file drag (tauri-plugin-drag) — into Finder / Explorer / editors — instead of the HTML5 drag,
// which only carries the paths as text outside the app.
//
// Inside the window it replays the standard events (dragstart, dragenter, dragover, dragleave,
// drop, dragend) with a shared DataTransfer on the element under the pointer, so the existing
// drop handlers in pane.ts / sidebar.ts work unchanged. The moment the pointer leaves the window
// the internal drag is ended (dragleave + dragend) and the OS drag takes over with the same paths.
import { startDrag as startNativeDrag } from "@crabnebula/tauri-plugin-drag";
import { dnd } from "./dnd";

const THRESHOLD = 5; // px before a press becomes a drag

type Pending = { src: Element; target: Element; id: number; x: number; y: number };
type Active = { src: Element; id: number; dt: DataTransfer; cur: Element | null; accepted: boolean; ghost: HTMLElement };

let pending: Pending | null = null;
let active: Active | null = null;
let suppressClick = false;

const isDraggable = (el: Element | null) => el?.closest<HTMLElement>('[draggable="true"]') ?? null;

function fire(type: string, el: Element, a: Active, e: { clientX: number; clientY: number; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }, related: Element | null = null) {
  const ev = new DragEvent(type, {
    bubbles: true,
    cancelable: type !== "dragleave" && type !== "dragend",
    composed: true,
    dataTransfer: a.dt,
    clientX: e.clientX,
    clientY: e.clientY,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    relatedTarget: related,
  });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
}

function ghostFor(paths: string[]) {
  const g = document.createElement("div");
  g.className = "drag-ghost";
  const name = paths[0]?.split(/[\\/]/).filter(Boolean).pop() ?? "";
  g.textContent = paths.length > 1 ? `${name} 외 ${paths.length - 1}개` : name;
  document.body.append(g);
  return g;
}

/** Small PNG for the OS drag image: a file glyph with the item count. */
function dragIcon(count: number): string {
  const c = document.createElement("canvas");
  c.width = c.height = 48;
  const g = c.getContext("2d");
  if (g) {
    const css = getComputedStyle(document.documentElement);
    g.fillStyle = css.getPropertyValue("--panel").trim() || "#ffffff";
    g.strokeStyle = css.getPropertyValue("--accent").trim() || "#3d8bfd";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(10, 4);
    g.lineTo(30, 4);
    g.lineTo(40, 14);
    g.lineTo(40, 44);
    g.lineTo(10, 44);
    g.closePath();
    g.fill();
    g.stroke();
    if (count > 1) {
      g.fillStyle = css.getPropertyValue("--accent").trim() || "#3d8bfd";
      g.beginPath();
      g.arc(36, 36, 11, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#ffffff";
      g.font = "bold 12px sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(count > 99 ? "99+" : String(count), 36, 36.5);
    }
  }
  return c.toDataURL("image/png");
}

function begin(p: Pending, e: PointerEvent) {
  // The pane re-renders its rows on mousedown, so the pressed element may already be replaced.
  if (!p.target.isConnected) {
    const again = document.elementFromPoint(p.x, p.y);
    if (!again || !isDraggable(again)) return;
    p = { ...p, target: again, src: isDraggable(again)! };
  }
  const a: Active = { src: p.src, id: p.id, dt: new DataTransfer(), cur: null, accepted: false, ghost: null as unknown as HTMLElement };
  // The existing dragstart handler fills dnd.paths (and the DataTransfer) or cancels.
  if (fire("dragstart", p.target, a, { ...e, clientX: p.x, clientY: p.y })) return;
  if (!dnd.paths.length && !a.dt.types.length) return;
  a.ghost = ghostFor(dnd.paths);
  active = a;
  document.documentElement.classList.add("emu-dragging");
  window.getSelection()?.removeAllRanges();
  try {
    (p.target as Element).setPointerCapture?.(p.id);
  } catch {
    /* element may be gone after a re-render; window-level listeners still see the moves */
  }
  move(e);
}

function outside(e: PointerEvent) {
  return e.clientX < 0 || e.clientY < 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
}

function move(e: PointerEvent) {
  const a = active;
  if (!a) return;
  if (outside(e)) {
    goNative(e);
    return;
  }
  a.ghost.style.transform = `translate(${e.clientX + 14}px, ${e.clientY + 10}px)`;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  if (el !== a.cur) {
    if (a.cur) fire("dragleave", a.cur, a, e, el);
    if (el) fire("dragenter", el, a, e, a.cur);
    a.cur = el;
  }
  a.accepted = el ? fire("dragover", el, a, e) : false;
  document.documentElement.classList.toggle("emu-drop-no", !a.accepted);
  document.documentElement.classList.toggle("emu-drop-move", a.accepted && e.shiftKey);
}

function finish(e: { clientX: number; clientY: number; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }, drop: boolean) {
  const a = active;
  if (!a) return;
  active = null;
  if (a.cur) {
    if (drop && a.accepted) fire("drop", a.cur, a, e);
    else fire("dragleave", a.cur, a, e);
  }
  fire("dragend", a.src.isConnected ? a.src : document.body, a, e);
  a.ghost.remove();
  document.documentElement.classList.remove("emu-dragging", "emu-drop-no", "emu-drop-move");
  // The click that follows the release is not a click on whatever is under the pointer.
  suppressClick = true;
  setTimeout(() => (suppressClick = false), 0);
}

/** Pointer left the window: end the internal drag and hand the files to the OS. */
function goNative(e: PointerEvent) {
  const paths = [...dnd.paths];
  finish(e, false);
  if (!paths.length) return;
  startNativeDrag({ item: paths, icon: dragIcon(paths.length), mode: "copy" }).catch((err) => console.warn("native drag failed", err));
}

export function installDragEmulation() {
  // Native HTML5 drags of our draggable rows would only carry text outside the app.
  document.addEventListener(
    "dragstart",
    (e) => {
      if (e.isTrusted && isDraggable(e.target as Element)) e.preventDefault();
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    (e) => {
      pending = null;
      if (e.button !== 0 || active) return;
      const t = e.target as Element;
      if (t.closest("input, textarea, select, [contenteditable]")) return;
      const src = isDraggable(t);
      if (src) pending = { src, target: t, id: e.pointerId, x: e.clientX, y: e.clientY };
    },
    true,
  );
  window.addEventListener(
    "pointermove",
    (e) => {
      if (active) {
        if (e.pointerId === active.id) move(e);
        return;
      }
      if (pending && e.pointerId === pending.id && (e.buttons & 1) && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) >= THRESHOLD) {
        const p = pending;
        pending = null;
        begin(p, e);
      }
    },
    true,
  );
  const up = (e: PointerEvent) => {
    pending = null;
    if (active && e.pointerId === active.id) finish(e, e.type === "pointerup");
  };
  window.addEventListener("pointerup", up, true);
  window.addEventListener(
    "click",
    (e) => {
      if (suppressClick) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
  window.addEventListener("pointercancel", up, true);
  window.addEventListener(
    "keydown",
    (e) => {
      if (active && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish({ clientX: -1, clientY: -1, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, false);
      } else if (active && e.key === "Shift") document.documentElement.classList.toggle("emu-drop-move", active.accepted);
    },
    true,
  );
  window.addEventListener("keyup", (e) => {
    if (active && e.key === "Shift") document.documentElement.classList.remove("emu-drop-move");
  });
  window.addEventListener("blur", () => {
    if (active) finish({ clientX: -1, clientY: -1, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, false);
  });
}
