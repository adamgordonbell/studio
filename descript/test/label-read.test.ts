/** label-read.test.ts — a labeling file is read as one, or refused by name (lib/labels.ts `readLabelFile`), and what may be done with it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { labelsToDecide, readLabelFile } from "../lib/labels.js";
import { labelingOf, tilingTo } from "./tiling-fixture.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "label-read-"));
afterAll(() => fs.rmSync(dir, { recursive: true }));
let n = 0;
const read = (text: string) => {
  const file = path.join(dir, `${n++}.labels.json`);
  fs.writeFileSync(file, text);
  return { file, ...readLabelFile(file) };
};
const word = { kind: "word", w: "hi", start: 0, end: 1 };

it("says what made it, where the file does", () => {
  const r = read(JSON.stringify({ tiler: "tile-v15", contract: "contract-v1", wordsHash: "abc", imprintVersion: "imp-v4", labels: [word] }));
  expect(r.tiling!.words[0].w).toBe("hi");
  expect(r.origin).toEqual({ tiler: "tile-v15", contract: "contract-v1", words: "abc", imprint: "imp-v4" });
  expect(read(JSON.stringify({ labels: [word] })).refused).toBeNull();
});

it.each([
  ["cut off", '{"labels": [', /JSON/],
  ["no labels", '{"labels": []}', /holds no labels/],
  ["a kind nobody knows", JSON.stringify({ labels: [{ ...word, kind: "breath" }] }), /tile 0 is not one of word, silence, noise/],
  ["a word with no text", JSON.stringify({ labels: [{ kind: "word", start: 0, end: 1 }] }), /word with no text/],
  ["a tile with no end", JSON.stringify({ labels: [{ ...word, end: null }] }), /no start or end/],
  ["a hole", JSON.stringify({ labels: [word, { ...word, start: 2, end: 3 }] }), /leaves a hole after 1/],
])("%s: refused, naming the file", (_, text, why) => {
  const r = read(text);
  expect(r).toMatchObject({ tiling: null, refused: expect.stringMatching(why) });
  expect(r.refused).toContain(r.file);
  expect(labelsToDecide({ ...labelingOf(tilingTo(1)), tilings: null, refused: r.refused! })).toEqual({ tilings: null, why: r.refused });
});

it("one short of its recording decides nothing, and says so", () => {
  expect(labelsToDecide(labelingOf(tilingTo(100), 1000))).toMatchObject({ tilings: null, why: "labels cover 0–1:40 of 16:40" });
  expect(labelsToDecide(null)).toEqual({ tilings: null, why: null });
});
