import { expect, it } from "vitest";
import { defaults, merge } from "./settings";

it("merges stored settings safely", () => {
  const d = defaults("/home/me");
  const m = merge(d, { theme: "nord", fontSize: 99, layout: 3, panes: "bad", favorites: [{ name: "a", path: "/a" }, { x: 1 }] });
  expect(m.theme).toBe("nord");
  expect(m.fontSize).toBe(28);
  expect(m.layout).toBe(2);
  expect(m.panes).toEqual(d.panes);
  expect(m.favorites).toEqual([{ name: "a", path: "/a" }]);
  expect(merge(d, null)).toEqual(d);
});
