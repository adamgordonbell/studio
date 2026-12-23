/**
 * filler-cut-two-sequences.test.ts — a filler cut stays on the clock of the row's own clip.
 *
 * ep125 draft6 plays from TWO sequences (interview "Adam and Gwyn" + solo "Narration"),
 * each with its own clock, so an interview filler's span [s0,s1] is also covered by some
 * narration clip at the same seconds. Every link of the cut path used to resolve the clip
 * by span alone — the client's doFillerCut (first kept seg by span, ignoring the row's
 * tauId), the server fallback (buildFillerCutEdit), and the batch builder revert/redo uses
 * (buildCompCutBatchEdits). A probe found 44 of 271 draft6 clips resolving to the wrong
 * sequence that way: Remove cut narration audio for an interview "um".
 *
 * Each block also pins the single-sequence case, where every clip shares one ref and the
 * result must be what it was before.
 */

import { asRef, asComp } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { buildFillerCutEdit, buildCompCutBatchEdits } from "../lib/fst/edits.js";
import { fillerCutTarget, type SeamSeg } from "../lib/fst/cut-seam.js";

const clip = (id: string, ref: string, offset: number, duration: number): Tau =>
  ({ id, audioSegment: { mediaRefId: ref, offset, duration } }) as unknown as Tau;

const project = (taus: Tau[]): ResolvedProject =>
  ({ compositions: [{ composition: { name: "C", timeline: { superTau: { taus } } } }] }) as unknown as ResolvedProject;

// Narration clip NAR [0,20) listed FIRST, interview clip INT [0,20) second: the same
// seconds on two clocks — the worst case for a span-only lookup.
const TWO = project([clip("nar", "NAR", 0, 20), clip("int", "INT", 0, 20)]);
// Single sequence: two clips on the one combined ref.
const ONE = project([clip("a", "SEQ", 0, 10), clip("b", "SEQ", 30, 10)]);

const target = (edits: ReturnType<typeof buildFillerCutEdit>) => (edits[0] as { tauId: string }).tauId;

describe("buildFillerCutEdit — ref filter", () => {
  it("refId keeps the span fallback on the row's own sequence", () => {
    expect(target(buildFillerCutEdit(TWO, { op: "cut", comp: "C", refId: "INT", s0: asRef(5), s1: asRef(5.5) }))).toBe("int");
    expect(target(buildFillerCutEdit(TWO, { op: "cut", comp: "C", refId: "NAR", s0: asRef(5), s1: asRef(5.5) }))).toBe("nar");
  });

  it("a stale tauId hint whose clip still exists lends its ref to the fallback", () => {
    // The hinted clip no longer covers the span (say a prior cut moved its edge), but it is
    // still on the INT clock — the fallback must not wander onto NAR.
    const p = project([clip("nar", "NAR", 0, 20), clip("int", "INT", 0, 4), clip("int2", "INT", 4.2, 16)]);
    expect(target(buildFillerCutEdit(p, { op: "cut", comp: "C", tauId: "int", s0: asRef(5), s1: asRef(5.5) }))).toBe("int2");
  });

  it("refuses rather than cutting another sequence's clip", () => {
    const p = project([clip("nar", "NAR", 0, 20), clip("int", "INT", 30, 10)]);
    expect(() => buildFillerCutEdit(p, { op: "cut", comp: "C", refId: "INT", s0: asRef(5), s1: asRef(5.5) })).toThrow(/no kept clip.*on ref INT/);
  });

  it("without refId or a live hint: the old first-by-span match", () => {
    expect(target(buildFillerCutEdit(TWO, { op: "cut", comp: "C", s0: asRef(5), s1: asRef(5.5) }))).toBe("nar");
  });

  it("single sequence: same clip with or without a ref, hinted or not", () => {
    for (const spec of [
      { s0: asRef(32), s1: asRef(32.5) },
      { refId: "SEQ", s0: asRef(32), s1: asRef(32.5) },
      { tauId: "a", s0: asRef(32), s1: asRef(32.5) }, // stale hint (a doesn't cover it) → fallback, same ref
      { tauId: "gone", s0: asRef(32), s1: asRef(32.5) },
    ]) {
      expect(target(buildFillerCutEdit(ONE, { op: "cut", comp: "C", ...spec }))).toBe("b");
    }
  });
});

describe("buildCompCutBatchEdits — ref filter (revert/redo of a comp cut)", () => {
  it("refId groups every band onto clips of that ref", () => {
    const { edits, skipped } = buildCompCutBatchEdits(TWO, "C", [{ s0: asRef(2), s1: asRef(2.5) }, { s0: asRef(8), s1: asRef(8.5) }], "INT");
    expect(skipped).toEqual([]);
    expect(edits.map((e) => (e as { tauId: string }).tauId)).toEqual(["int"]);
  });

  it("without refId: the old behaviour (first clip by span)", () => {
    const { edits } = buildCompCutBatchEdits(TWO, "C", [{ s0: asRef(2), s1: asRef(2.5) }]);
    expect(edits.map((e) => (e as { tauId: string }).tauId)).toEqual(["nar"]);
  });

  it("single sequence: identical edits with or without the ref", () => {
    const spans = [{ s0: asRef(2), s1: asRef(2.5) }, { s0: asRef(32), s1: asRef(32.5) }];
    expect(buildCompCutBatchEdits(ONE, "C", spans, "SEQ")).toEqual(buildCompCutBatchEdits(ONE, "C", spans));
  });
});

describe("fillerCutTarget — the client's clip pick", () => {
  const seg = (tauId: string, sourceId: string, sourceStart: number, sourceEnd: number): SeamSeg => ({
    type: "kept",
    tauId,
    sourceId,
    sourceStart: asRef(sourceStart),
    sourceEnd: asRef(sourceEnd),
    outStart: asComp(0),
    outEnd: asComp(sourceEnd - sourceStart),
  });
  const twoSegs = [seg("nar", "NAR", 0, 20), seg("int", "INT", 0, 20)];

  it("honours the row's tauId over the first span match", () => {
    expect(fillerCutTarget(twoSegs, { tauId: "int" }, 5, 5.5)).toMatchObject({ clip: { tauId: "int" }, refId: "INT" });
  });

  it("a row whose clip is gone (split mid-burst) stays on its refId", () => {
    expect(fillerCutTarget(twoSegs, { tauId: "gone", refId: "INT" }, 5, 5.5)).toMatchObject({ clip: { tauId: "int" }, refId: "INT" });
  });

  it("no tauId, no refId: the old first-by-span pick", () => {
    expect(fillerCutTarget(twoSegs, {}, 5, 5.5)).toMatchObject({ clip: { tauId: "nar" }, refId: undefined });
  });

  it("single sequence: picks what the old span lookup picked", () => {
    const one = [seg("a", "SEQ", 0, 10), seg("b", "SEQ", 30, 40)];
    const old = (s0: number, s1: number) => one.find((s) => s.sourceStart! - 1e-6 <= s0 && s.sourceEnd! + 1e-6 >= s1);
    for (const row of [{}, { tauId: "b" }, { tauId: "a" }, { tauId: "gone", refId: "SEQ" }]) {
      expect(fillerCutTarget(one, row, 32, 32.5).clip).toBe(old(32, 32.5));
      expect(fillerCutTarget(one, row, 2, 2.5).clip).toBe(old(2, 2.5));
    }
  });
});
