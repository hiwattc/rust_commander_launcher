import { expect, it } from "vitest";
import { chosung, fold, isChosung, matchesAll, terms } from "./format";

it("matches NFD (macOS) Hangul names with NFC queries", () => {
  const nfd = "실시간자막_2024.txt".normalize("NFD");
  expect(nfd).not.toBe("실시간자막_2024.txt");
  expect(matchesAll(nfd, terms("자막"))).toBe(true);
  expect(matchesAll("실시간자막.txt", terms("자막".normalize("NFD")))).toBe(true);
  expect(fold(nfd).startsWith(fold("실시"))).toBe(true);
});

it("extracts Hangul initial consonants", () => {
  expect(chosung("깃허브 Docs")).toBe("ㄱㅎㅂ docs");
  expect(chosung("까치".normalize("NFD"))).toBe("ㄲㅊ");
  expect(isChosung("ㄱㅎ")).toBe(true);
  expect(isChosung("깃")).toBe(false);
  expect(chosung("배포 절차").includes("ㅂㅍ")).toBe(true);
});
