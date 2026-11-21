import { expect, it } from "vitest";
import { THEMES, contrast, tokens } from "./themes";

it("main text stays readable in every theme", () => {
  for (const t of THEMES) {
    const k = tokens(t.seed);
    for (const bg of ["--bg", "--panel", "--cursor", "--selected"]) {
      expect(contrast(k["--text"], k[bg]), `${t.id} text on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(k["--text-muted"], k["--bg"]), `${t.id} muted`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(k["--marked"], k["--bg"]), `${t.id} marked`).toBeGreaterThanOrEqual(3);
    for (const [name, v] of Object.entries(k).filter(([n]) => n.startsWith("--kind-") || n.startsWith("--syn-"))) {
      expect(contrast(v, k["--bg"]), `${t.id} ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});
