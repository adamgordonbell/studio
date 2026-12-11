import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { rendererFiles } from "../src/commands/eject";

describe("eject: rendererFiles", () => {
  it("takes the renderer and every module it reaches, and nothing from the compiler", () => {
    const files = rendererFiles();
    expect(files).toContain("src/renderer/index.ts");
    expect(files).toContain("src/zoom.ts"); // reached from ContinuousVideo, two levels up
    expect(files.some((f) => f.startsWith("src/compiler/"))).toBe(false);
    for (const f of files) expect(existsSync(path.resolve(f))).toBe(true);
  });

  it("is closed: every relative import in a copied file is itself copied", () => {
    const files = new Set(rendererFiles());
    for (const f of files) {
      if (!/\.tsx?$/.test(f)) continue;
      for (const m of readFileSync(f, "utf-8").matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)) {
        const base = path.join(path.dirname(f), m[1]);
        const hit = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].some((c) => files.has(c));
        expect(hit, `${f} → ${m[1]}`).toBe(true);
      }
    }
  });
});
