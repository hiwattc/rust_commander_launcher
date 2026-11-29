import { expect, it } from "vitest";
import { blocksOf, markedHtml, visibleIn, type DiffRow } from "./compare";

const counts = (o: Partial<Record<"same" | "diff" | "leftOnly" | "rightOnly" | "error", number>> = {}) => ({ same: 0, diff: 0, leftOnly: 0, rightOnly: 0, error: 0, ...o });

it("filters files by status and folders by what they contain", () => {
  const file = (status: "same" | "diff" | "leftOnly") => ({ status, counts: counts({ [status]: 1 }), hasChildren: false });
  expect(visibleIn("all", file("same"))).toBe(true);
  expect(visibleIn("changes", file("same"))).toBe(false);
  expect(visibleIn("changes", file("leftOnly"))).toBe(true);
  expect(visibleIn("diff", file("leftOnly"))).toBe(false);
  // Folder marked "diff" only because of a left-only file: hidden under "다름", shown under "왼쪽만".
  const dir = { status: "diff" as const, counts: counts({ same: 3, leftOnly: 1 }), hasChildren: true };
  expect(visibleIn("diff", dir)).toBe(false);
  expect(visibleIn("leftOnly", dir)).toBe(true);
  expect(visibleIn("same", dir)).toBe(true);
  // Folder that exists on one side only, holding only empty folders.
  expect(visibleIn("rightOnly", { status: "rightOnly", counts: counts(), hasChildren: true })).toBe(true);
});

it("marks changed characters and escapes html", () => {
  expect(markedHtml("a<b>c", [[1, 4]])).toBe("a<mark>&lt;b&gt;</mark>c");
  expect(markedHtml("x&y")).toBe("x&amp;y");
});

it("groups non-equal rows into change blocks", () => {
  const rows: DiffRow[] = [{ k: "e" }, { k: "c" }, { k: "i" }, { k: "e" }, { k: "d" }, { k: "d" }];
  expect(blocksOf(rows)).toEqual([
    { start: 1, end: 3, kind: "c" },
    { start: 4, end: 6, kind: "d" },
  ]);
});
