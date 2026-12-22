/**
 * trim-two-sequences.test.ts — a trim's outward bound looks past clips from another sequence.
 *
 * buildCompTrimEdit bounds an outward edge by the nearest same-ref clip in comp order, and
 * only ever looked at the IMMEDIATELY adjacent audio clip. ep125 draft6 interleaves interview
 * and narration clips (two sequences, two clocks), so that adjacent clip was often from the
 * other sequence: the scan stopped there and an interview clip could grow over material the
 * next interview clip already plays (126 trim cases on draft6 went from accepted to refused
 * once the scan skips other-sequence clips).
 *
 * The single-sequence cases pin the old behaviour, including a clip on a ref that is in NO
 * sequence (a regenerated narration WAV), which still stops the scan.
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { buildCompTrimEdit, otherSequence } from "../lib/fst/edits.js";

const clip = (id: string, ref: string, offset: number, duration: number): Tau =>
  ({ id, audioSegment: { mediaRefId: ref, offset, duration } }) as unknown as Tau;

/** sequences: combined ref → its track refs. */
const project = (taus: Tau[], sequences: Record<string, string[]> = {}): ResolvedProject =>
  ({
    compositions: [{ composition: { name: "C", timeline: { superTau: { taus } } } }],
    sequences: Object.entries(sequences).map(([seq, tracks]) => ({
      mediaRef: { id: seq },
      tracks: tracks.map((t) => ({ mediaRef: { id: t } })),
    })),
  }) as unknown as ResolvedProject;

const SEQS = { INT: ["adam", "gwyn"], NAR: ["narr"] };
const trim = (p: ResolvedProject, tauId: string, edge: "start" | "end", toSrcTime: number) =>
  buildCompTrimEdit(p, { op: "trim", comp: "C", tauId, edge, toSrcTime: asRef(toSrcTime) });

describe("buildCompTrimEdit — two sequences", () => {
  // interview A [10,20), narration N [10,30), interview B [25,35): A's next interview clip
  // is B, two comp positions on.
  const TWO = project([clip("a", "INT", 10, 10), clip("n", "NAR", 10, 20), clip("b", "INT", 25, 10)], SEQS);

  it("an end edge is bounded by the next clip of its OWN sequence, past the other sequence's clip", () => {
    expect(() => trim(TWO, "a", "end", 27)).toThrow(/would overlap the next clip \(starts 25\.000\)/);
    expect(trim(TWO, "a", "end", 25)).toHaveLength(1); // edges meet — allowed
  });

  it("a start edge likewise", () => {
    expect(() => trim(TWO, "b", "start", 18)).toThrow(/would overlap the previous clip \(ends 20\.000\)/);
    expect(trim(TWO, "b", "start", 20)).toHaveLength(1);
  });

  it("the narration clip is bounded by nothing it does not share a sequence with", () => {
    expect(trim(TWO, "n", "end", 40)).toHaveLength(1);
    expect(trim(TWO, "n", "start", 2)).toHaveLength(1);
  });

  it("a backward jump in its own sequence still gives no bound", () => {
    const p = project([clip("a", "INT", 30, 5), clip("n", "NAR", 0, 5), clip("b", "INT", 10, 5)], SEQS);
    expect(trim(p, "a", "end", 50)).toHaveLength(1);
  });
});

describe("buildCompTrimEdit — single sequence is unchanged", () => {
  const cases: [Tau[], string, "start" | "end", number][] = [];
  // all on one ref
  const one = [clip("a", "SEQ", 0, 10), clip("b", "SEQ", 12, 10), clip("c", "SEQ", 30, 5)];
  // a regenerated WAV (ref in no sequence) between two sequence clips stops the scan, as before
  const wav = [clip("a", "SEQ", 0, 10), clip("w", "WAV", 0, 3), clip("b", "SEQ", 12, 10)];
  // per-track refs (the duplicate-audio exception): different refs, same sequence
  const per = [clip("a", "adam", 0, 10), clip("g", "gwyn", 11, 3), clip("b", "adam", 12, 10)];
  for (const taus of [one, wav, per])
    for (const id of taus.map((t) => t.id))
      for (const [edge, to] of [["end", 11], ["end", 13], ["end", 40], ["start", 0], ["start", 9], ["start", 11.5]] as const)
        cases.push([taus, id, edge, to]);

  it("same edits (or the same refusal) with and without the sequence table", () => {
    const outcome = (p: ResolvedProject, id: string, edge: "start" | "end", to: number) => {
      try {
        return trim(p, id, edge, to);
      } catch (e) {
        return (e as Error).message;
      }
    };
    for (const [taus, id, edge, to] of cases) {
      const withSeqs = project(taus, { SEQ: ["adam", "gwyn"] });
      const without = project(taus); // otherSequence is a no-op: the pre-fix behaviour
      expect(outcome(withSeqs, id, edge, to)).toEqual(outcome(without, id, edge, to));
    }
  });

  it("the regenerated-WAV clip still stops the scan (no bound past it)", () => {
    const p = project(wav, { SEQ: ["adam", "gwyn"] });
    expect(trim(p, "a", "end", 15)).toHaveLength(1);
  });
});

describe("otherSequence", () => {
  const p = project([], { INT: ["adam", "gwyn"], NAR: ["narr"], BOTH: ["shared", "narr"] });
  const other = otherSequence(p);
  it("refs of two sequences are other; a ref in none, or a shared one, is not", () => {
    expect(other("INT", "NAR")).toBe(true);
    expect(other("adam", "narr")).toBe(true);
    expect(other("INT", "gwyn")).toBe(false);
    expect(other("INT", "WAV")).toBe(false);
    expect(other("NAR", "BOTH")).toBe(true);
    expect(other("narr", "BOTH")).toBe(false); // narr is a track of BOTH too
  });
});
