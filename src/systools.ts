// "시스템 도구" (F9): OS admin tools — click / Enter launches. Also lists OS-wide shortcuts.
import { api, errMsg, type SysShortcut, type SysTool } from "./api";
import { modal, toast } from "./dialogs";
import { h, matchesAll, terms } from "./format";
import { ICONS } from "./icons";

let cache: [SysTool[], SysShortcut[]] | null = null;

export async function openSystemTools() {
  try {
    cache ??= await api.systemTools();
  } catch (e) {
    toast(errMsg(e), "error");
    return;
  }
  const [tools, shortcuts] = cache;
  if (!tools.length) {
    toast("이 OS에서는 시스템 도구 목록을 지원하지 않습니다.");
    return;
  }

  const input = h("input", { class: "input", type: "text", placeholder: "도구 이름 찾기 (예: 디스크, 네트워크, 서비스)", spellcheck: "false" });
  const list = h("div", { class: "st-list" });
  const keys = h("div", { class: "st-keys" }, h("div", { class: "st-group-title" }, "시스템 단축키"));
  for (const s of shortcuts) keys.append(h("div", { class: "st-key-row" }, h("kbd", {}, s.keys), h("span", {}, s.label)));
  const body = h("div", { class: "st" }, h("div", { class: "st-main" }, input, list), keys);

  let visible: SysTool[] = [];
  let sel = 0;
  let buttons: HTMLButtonElement[] = [];

  const launch = async (t: SysTool) => {
    try {
      await api.launchTool(t.id);
      toast(`${t.label} 실행`, "ok", 1500);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const mark = () => {
    buttons.forEach((b, i) => b.classList.toggle("sel", i === sel));
    buttons[sel]?.scrollIntoView({ block: "nearest" });
  };

  const draw = () => {
    const ts = terms(input.value);
    visible = tools.filter((t) => !ts.length || matchesAll(`${t.label} ${t.detail} ${t.group} ${t.shortcut}`, ts));
    sel = Math.min(sel, Math.max(0, visible.length - 1));
    list.replaceChildren();
    buttons = [];
    let group = "";
    for (const t of visible) {
      if (t.group !== group) {
        group = t.group;
        list.append(h("div", { class: "st-group-title" }, group));
      }
      const b = h(
        "button",
        { class: "st-item", title: `${t.label} 실행` },
        h("span", { class: "st-ic", html: ICONS.tools }),
        h("span", { class: "st-text" }, h("span", { class: "st-label" }, t.label), h("span", { class: "st-detail" }, t.detail)),
        t.shortcut ? h("kbd", {}, t.shortcut) : h("span", {}),
      );
      const idx = buttons.length;
      b.addEventListener("click", () => {
        sel = idx;
        mark();
        launch(t);
      });
      buttons.push(b);
      list.append(b);
    }
    if (!visible.length) list.append(h("div", { class: "st-empty" }, "일치하는 도구가 없습니다"));
    mark();
  };
  input.addEventListener("input", () => {
    sel = 0;
    draw();
  });
  draw();

  await modal({
    title: "시스템 도구",
    body,
    wide: true,
    focus: input,
    buttons: [{ label: "닫기", value: true }],
    onKey: (e) => {
      if (e.isComposing) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (visible.length) sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + visible.length) % visible.length;
        mark();
        return true;
      }
      if (e.key === "Enter" && visible[sel]) {
        launch(visible[sel]);
        return true;
      }
      return false;
    },
  });
}
