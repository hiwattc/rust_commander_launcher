// Modal dialogs, context menus and toasts.
import { h } from "./format";

export interface Button<T> {
  label: string;
  value: T;
  primary?: boolean;
  danger?: boolean;
}

let openCount = 0;
export const isModalOpen = () => openCount > 0 || !!document.querySelector(".menu");
/** Custom overlays (launchers) count as modal so global shortcuts stay off; call the result to release. */
export function holdModal(): () => void {
  openCount++;
  let done = false;
  return () => {
    if (!done) openCount--;
    done = true;
  };
}

/** Generic modal. Resolves with the clicked button value, or null on Esc / backdrop click. */
export function modal<T>(opts: {
  title: string;
  body?: HTMLElement | string;
  buttons: Button<T>[];
  /** Element to focus first (else the primary button). */
  focus?: HTMLElement;
  /** Enter (outside textareas) triggers the primary button; return false to block closing. */
  beforeClose?: (v: T | null) => boolean | Promise<boolean>;
  wide?: boolean;
  /** Sees keys first; return true when handled. */
  onKey?: (e: KeyboardEvent, close: (v: T | null) => void) => boolean;
}): Promise<T | null> {
  return new Promise((resolve) => {
    openCount++;
    const prevFocus = document.activeElement as HTMLElement | null;
    const back = h("div", { class: "modal-back" });
    const box = h("div", { class: "modal" + (opts.wide ? " wide" : ""), role: "dialog", "aria-modal": "true" });
    box.append(h("div", { class: "modal-title" }, opts.title));
    if (opts.body) {
      const body = h("div", { class: "modal-body" });
      if (typeof opts.body === "string") body.textContent = opts.body;
      else body.append(opts.body);
      box.append(body);
    }
    const row = h("div", { class: "modal-buttons" });
    let primaryBtn: HTMLButtonElement | null = null;
    let closing = false;
    const close = async (v: T | null) => {
      if (closing) return;
      if (opts.beforeClose) {
        closing = true;
        const ok = await opts.beforeClose(v);
        closing = false;
        if (!ok) return;
      }
      back.remove();
      openCount--;
      document.removeEventListener("keydown", onKey, true);
      prevFocus?.focus?.();
      resolve(v);
    };
    for (const b of opts.buttons) {
      const btn = h("button", { class: "btn" + (b.primary ? " primary" : "") + (b.danger ? " danger" : "") }, b.label);
      btn.addEventListener("click", () => close(b.value));
      if (b.primary) primaryBtn = btn;
      row.append(btn);
    }
    box.append(row);
    back.append(box);
    back.addEventListener("mousedown", (e) => {
      if (e.target === back) close(null);
    });
    const onKey = (e: KeyboardEvent) => {
      if (!document.body.contains(back)) return;
      if (opts.onKey?.(e, close)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      } else if (e.key === "Enter" && !e.isComposing && !(e.target instanceof HTMLTextAreaElement)) {
        const target = e.target as HTMLElement;
        if (target instanceof HTMLButtonElement && box.contains(target)) return; // let the button click
        const primary = opts.buttons.find((b) => b.primary);
        if (primary) {
          e.preventDefault();
          e.stopPropagation();
          close(primary.value);
        }
      }
      // Keep global shortcuts away while a dialog is open.
      e.stopPropagation();
    };
    document.addEventListener("keydown", onKey, true);
    document.body.append(back);
    (opts.focus ?? primaryBtn ?? box.querySelector("button"))?.focus();
  });
}

/** Text input dialog. `select` = [start, end] of the initial selection. */
export async function prompt(
  title: string,
  label: string,
  initial = "",
  opts: { select?: [number, number]; okLabel?: string; validate?: (v: string) => string | null } = {},
): Promise<string | null> {
  const input = h("input", { class: "input", type: "text", spellcheck: "false", autocomplete: "off" });
  input.value = initial;
  const err = h("div", { class: "modal-error" });
  const body = h("div", { class: "field" }, h("label", {}, label), input, err);
  queueMicrotask(() => {
    const [s, e] = opts.select ?? [0, initial.length];
    input.setSelectionRange(s, e);
  });
  const v = await modal<string>({
    title,
    body,
    focus: input,
    buttons: [
      { label: "취소", value: "" },
      { label: opts.okLabel ?? "확인", value: "ok", primary: true },
    ],
    beforeClose: (b) => {
      if (b !== "ok") return true;
      const msg = opts.validate?.(input.value) ?? null;
      err.textContent = msg ?? "";
      return !msg;
    },
  });
  return v === "ok" ? input.value : null;
}

export async function confirm(title: string, message: string | HTMLElement, okLabel = "확인", danger = false) {
  const v = await modal<boolean>({
    title,
    body: message,
    buttons: [
      { label: "취소", value: false },
      { label: okLabel, value: true, primary: true, danger },
    ],
  });
  return v === true;
}

// ------------------------------------------------------------------ context menu
export type MenuItem =
  | "sep"
  | { label: string; action: () => void; shortcut?: string; disabled?: boolean; danger?: boolean; checked?: boolean; icon?: string };

export function menu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const el = h("div", { class: "menu", role: "menu" });
  const buttons: HTMLButtonElement[] = [];
  for (const it of items) {
    if (it === "sep") {
      el.append(h("div", { class: "menu-sep" }));
      continue;
    }
    const b = h(
      "button",
      { class: "menu-item" + (it.danger ? " danger" : ""), disabled: !!it.disabled, role: "menuitem" },
      h("span", { class: "menu-check", html: it.checked ? "✓" : it.icon ?? "" }),
      h("span", { class: "menu-label" }, it.label),
      h("span", { class: "menu-key" }, it.shortcut ?? ""),
    );
    b.addEventListener("click", () => {
      closeMenu();
      it.action();
    });
    buttons.push(b);
    el.append(b);
  }
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + "px";
  el.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
  const enabled = buttons.filter((b) => !b.disabled);
  let idx = -1;
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closeMenu();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      idx = (idx + (e.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
      enabled[idx]?.focus();
    } else if (e.key === "Enter" && idx < 0) {
      e.preventDefault();
    }
  };
  const onDown = (e: MouseEvent) => {
    if (!el.contains(e.target as Node)) closeMenu();
  };
  menuCleanup = () => {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("mousedown", onDown, true);
    window.removeEventListener("blur", closeMenu);
    el.remove();
  };
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("mousedown", onDown, true);
  window.addEventListener("blur", closeMenu);
  el.tabIndex = -1;
  el.focus();
}

let menuCleanup: (() => void) | null = null;
export function closeMenu() {
  const f = menuCleanup;
  menuCleanup = null;
  f?.();
}

// ------------------------------------------------------------------ toasts
export function toast(message: string, kind: "info" | "error" | "ok" = "info", ms = 3500) {
  let host = document.querySelector<HTMLElement>(".toasts");
  if (!host) {
    host = h("div", { class: "toasts" });
    document.body.append(host);
  }
  const t = h("div", { class: "toast " + kind }, message);
  t.addEventListener("click", () => t.remove());
  host.append(t);
  setTimeout(() => t.remove(), kind === "error" ? Math.max(ms, 6000) : ms);
}
