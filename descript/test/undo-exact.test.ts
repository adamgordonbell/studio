/**
 * undo-exact.test.ts — UNDO GIVES THE DOCUMENT BACK, byte for byte, whatever was written and wherever.
 *
 * Every kind of write (test/undo-harness.ts, `WRITES`), at places a seed picks, on every fixture of
 * the edit table (the episode: test/undo-exact-episode.test.ts), with both front ends' records:
 *
 *   one write:        undo → the bytes from before; redo → the bytes from after; undo again → before
 *   several, piled up: ⌘Z all the way back, then ⌘⇧Z all the way on, the document as it was at each step
 *
 * Every document on the way is one the app opens (test/setup/app-accepts-edits.ts checks each
 * `applyEdits` in this tier). What undo does not give back is `KNOWN` (test/undo-harness.ts) and in
 * docs/edits-and-undo.md. A case that fails names its fixture and seed: `UNDO_CASE="cards 67"` runs that one.
 */
import { describe, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { tick } from "./tick.js";
import { halved, history, KINDS, one, settled, silenced, spaced, uneven } from "./undo-harness.js";

describe.each(Object.keys(FIXTURES) as FixtureName[])("undo is exact on a small project: %s", (f) => {
  const whole = settled(resolveProject(FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
  const halves = settled(halved(whole)), gapped = settled(uneven(whole)), quiet = settled(silenced(whole)), roomy = settled(spaced(whole));
  it("one write of every kind, at 4 places", async () => {
    for (const kind of KINDS) {
      let n = 0;
      for (let seed = 1; seed <= 4; seed++) for (const by of ["editor", "command"] as const) n += Number(one(kind === "merge" ? halves : kind === "restore" ? quiet : kind === "space" ? roomy : seed === 4 ? gapped : whole, kind, seed, by));
      expect(n, kind).toBeGreaterThan(0);
      await tick();
    }
  });
  it("24 histories of two to four writes", async () => {
    for (let seed = 1; seed <= 24; seed++) {
      history(seed % 4 === 0 ? halves : seed % 4 === 1 ? gapped : whole, `${f} ${seed}`, 2 + (seed % 3));
      if (seed % 10 === 0) await tick();
    }
  });
});
