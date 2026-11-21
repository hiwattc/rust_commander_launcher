// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./dialogs", () => ({ toast: vi.fn(), modal: vi.fn() }));

it(":w :q :q! :wq :x reach the editor", async () => {
  const { defineExCommands } = await import("./editor");
  defineExCommands();
  const view = new EditorView({ state: EditorState.create({ doc: "hello", extensions: [vim()] }), parent: document.body });
  const fake = { dirty: false, save: vi.fn(async () => true), close: vi.fn(async () => {}) };
  (view as unknown as { _ftEditor: typeof fake })._ftEditor = fake;
  const cm = getCM(view)!;
  const ex = (c: string) => Vim.handleEx(cm as never, c);

  ex("w");
  expect(fake.save).toHaveBeenCalledWith(false);
  ex("w!");
  expect(fake.save).toHaveBeenLastCalledWith(true);

  fake.dirty = true;
  ex("q"); // unsaved: refused
  expect(fake.close).not.toHaveBeenCalled();
  ex("q!");
  expect(fake.close).toHaveBeenCalledWith(true);

  fake.close.mockClear();
  fake.save.mockClear();
  ex("wq");
  await new Promise((r) => setTimeout(r, 0));
  expect(fake.save).toHaveBeenCalled();
  expect(fake.close).toHaveBeenCalledWith(true);

  fake.close.mockClear();
  fake.dirty = false;
  ex("x");
  await new Promise((r) => setTimeout(r, 0));
  expect(fake.close).toHaveBeenCalled();
  view.destroy();
});

it(":set nu / rnu / nonu toggle line numbers, relative numbers follow the cursor", async () => {
  const { defineExCommands, numberGutter } = await import("./editor");
  const S = await import("./settings");
  await S.loadSettings("/home"); // api mocked → defaults
  const settings = S.settings;
  defineExCommands();
  const view = new EditorView({ state: EditorState.create({ doc: "a\nb\nc\nd\ne", extensions: [vim()] }), parent: document.body });
  const fake = { setNumbers: vi.fn((n?: boolean, r?: boolean) => {
    settings.editorNumber = n ?? settings.editorNumber;
    settings.editorRelative = r ?? settings.editorRelative;
  }) };
  (view as unknown as { _ftEditor: typeof fake })._ftEditor = fake;
  const ex = (c: string) => Vim.handleEx(getCM(view)! as never, c);
  ex("set nonu");
  expect(settings.editorNumber).toBe(false);
  ex("set rnu");
  expect(settings.editorRelative).toBe(true);
  ex("set nu!");
  expect(settings.editorNumber).toBe(true);
  ex("set nornu");
  expect(settings.editorRelative).toBe(false);
  view.destroy();

  // hybrid gutter: cursor line absolute, others distance
  const g = new EditorView({ state: EditorState.create({ doc: "a\nb\nc\nd\ne", selection: { anchor: 4 }, extensions: [numberGutter(true, true)] }), parent: document.body });
  const nums = () => [...g.dom.querySelectorAll(".cm-relNumbers .cm-gutterElement")].map((e) => e.textContent).filter((t) => t);
  expect(nums().slice(-5)).toEqual(["2", "1", "3", "1", "2"]);
  g.dispatch({ selection: { anchor: 0 } });
  expect(nums().slice(-5)).toEqual(["1", "1", "2", "3", "4"]);
  g.destroy();
});
