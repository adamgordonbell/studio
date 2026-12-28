/**
 * undo-exact-episode.test.ts — the law of test/undo-exact.test.ts on an episode: clips and gaps the app
 * wrote, whose silences do not lie as the recording does, and a stored text that lacks a break its track
 * has. On a slice of it, and for the kinds that differ in what is rebuilt and joined on the whole.
 */
import { describe, expect, it } from "vitest";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { rebuildSpanStart } from "./stored-breaks-fixture.js";
import { tick } from "./tick.js";
import { EPISODES } from "./ui-edit-slice.js";
import { backAndOn, halved, history, KINDS, one, recorded, settled, spaced, type WriteKind } from "./undo-harness.js";

/** On the whole episode: the kinds that differ in what is rebuilt and joined. */
const LONG: WriteKind[] = ["redact a batch", "cut a batch", "strike"];
describe.each(EPISODES)("undo is exact on %s", (_, on) => {
  it.each(on.whole ? LONG : KINDS)("%s", async (kind) => {
    const { p0 } = on.storedBreaks();
    const p = settled(kind === "merge" ? halved(p0) : kind === "space" ? spaced(p0) : p0);
    for (let seed = 1; seed <= (on.whole ? 1 : 2); seed++) {
      one(p, kind, seed, seed % 2 === 1 ? "editor" : "command");
      await tick();
    }
  });
  // The stored text lacks a paragraph's end that the track has: a fresh merge there would add it, and
  // the write's rebuild reaches the word (stored-breaks-fixture.ts). No seed lands on it.
  on.sliceOnly("a silence at a break the stored text lacks, and beside it", async () => {
    const { p0, w, x, spec } = on.storedBreaks();
    const p = settled(p0), text = (q: ResolvedProject) => q.sequences[0].formattedWords.map((v) => v.trailing).join("");
    expect(rebuildSpanStart(x)).toBeLessThanOrEqual((w.startTime + w.endTime) / 2);
    for (const span of [spec, { ...spec, s0: w.startTime, s1: w.endTime }]) {
      const { edits } = buildTrackRedactBatchEdits(p, [span]);
      const after = applyEdits(p, edits, { share: true });
      if (span === spec) expect(text(after).split("\n").length, "the write adds no break").toBe(text(p).split("\n").length);
      for (const by of ["editor", "command"] as const) backAndOn(p, { kind: "redact", edits, p: after, rows: recorded(by, "redact", p, edits, after) }, by, "at the break");
      await tick();
    }
  });
  on.sliceOnly("5 histories of four writes", async () => {
    const p = settled(on.rolledUp());
    for (let seed = 1; seed <= 5; seed++) {
      history(p, `slice ${seed}`, 4);
      await tick();
    }
  });
});
