import { describe, expect, it } from "vitest";
import { baseName, crumbs, isInside, isRoot, join, parentOf, relative, setPlatform, samePath, stemLength } from "./paths";

describe("unix paths", () => {
  it("works", () => {
    setPlatform("/", false);
    expect(isRoot("/")).toBe(true);
    expect(parentOf("/Users/me")).toBe("/Users");
    expect(parentOf("/Users")).toBe("/");
    expect(parentOf("/")).toBe(null);
    expect(baseName("/Users/me/")).toBe("me");
    expect(join("/", "a")).toBe("/a");
    expect(join("/a", "b")).toBe("/a/b");
    expect(crumbs("/Users/me").map((c) => c.label)).toEqual(["/", "Users", "me"]);
    expect(isInside("/a/b/c", "/a/b")).toBe(true);
    expect(isInside("/a/bc", "/a/b")).toBe(false);
    expect(isInside("/x", "/")).toBe(true);
    expect(relative("/a/b/c/d.txt", "/a/b")).toBe("c/d.txt");
    expect(samePath("/a/b/", "/a/b")).toBe(true);
  });
});

describe("windows paths", () => {
  it("works", () => {
    setPlatform("\\", true);
    expect(isRoot("C:\\")).toBe(true);
    expect(parentOf("C:\\Users\\me")).toBe("C:\\Users");
    expect(parentOf("C:\\Users")).toBe("C:\\");
    expect(parentOf("C:\\")).toBe(null);
    expect(join("C:\\", "a")).toBe("C:\\a");
    expect(crumbs("C:\\Users\\me").map((c) => c.path)).toEqual(["C:\\", "C:\\Users", "C:\\Users\\me"]);
    expect(parentOf("\\\\srv\\share\\dir")).toBe("\\\\srv\\share\\");
    expect(crumbs("\\\\srv\\share\\dir").map((c) => c.label)).toEqual(["\\\\srv\\share", "dir"]);
    expect(samePath("c:\\users", "C:\\Users\\")).toBe(true);
    expect(isInside("C:\\a\\b", "c:\\A")).toBe(true);
    setPlatform("/", false);
  });
  it("stem", () => {
    expect(stemLength("a.tar.gz", false)).toBe(5);
    expect(stemLength(".bashrc", false)).toBe(7);
    expect(stemLength("dir.x", true)).toBe(5);
  });
});
