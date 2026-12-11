import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
// @ts-expect-error — JS module with .d.ts sidecar
import { parse } from "../src/compiler/grammar/msm-parser.js";

// Real scripts from examples/ (new layout: <project>/<script>.md), with the first VIDEO each names.
const EXAMPLES: [string, string][] = [["morph/morph", "host/head"]];

describe("parse real scripts", () => {
  for (const [name, video] of EXAMPLES) {
    // a script that moved fails here rather than quietly dropping out of the suite
    it(`parses ${name}`, () => {
      const ast = parse(readFileSync(`examples/${name}.md`, "utf-8"));
      expect(ast.videos[0].src).toBe(video);
      expect(ast.blocks.length).toBeGreaterThan(0);
    });
  }
});
