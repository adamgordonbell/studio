/**
 * comp-edits-two-sequences.test.ts — `edit-comp`'s `cut` stays on one sequence's clock.
 *
 * A `cut` names a SOURCE span and is resolved to "the clip holding it" at apply time. ep125
 * draft6 plays from two sequences (interview + narration), each on its own clock, so an
 * interview span is also held by some narration clip at the same seconds — and the old lookup
 * took whichever came first in comp order. Now `ref` (a sequence name or a ref id) picks the
 * clock, and a span held by clips of two sequences without one is refused.
 *
 * The single-sequence block pins that every old answer is unchanged, including a clip on a
 * ref in no sequence (a regenerated narration WAV) that shares the span: first-in-order wins,
 * as before.
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { parseCompEditSpecs, planCompEdits, listCompTaus, sequenceTagger, findComp, type CompEditSpec } from "../lib/comp-edits.js";

const clip = (id: string, ref: string, offset: number, duration: number): Tau =>
  ({ id, audioSegment: { mediaRefId: ref, offset, duration }, text: { string: id } }) as unknown as Tau;

const project = (taus: Tau[], sequences: Record<string, { name: string; tracks: string[] }> = {}): ResolvedProject => {
  const seqs = Object.entries(sequences).map(([id, s]) => ({
    mediaRef: { id, name: s.name },
    tracks: s.tracks.map((t) => ({ mediaRef: { id: t } })),
  }));
  const refs = new Set<string>([...taus.map((t) => t.audioSegment!.mediaRefId!), ...seqs.flatMap((s) => [s.mediaRef.id, ...s.tracks.map((t) => t.mediaRef.id)])]);
  return {
    compositions: [{ taus, composition: { name: "C", timeline: { superTau: { taus } } } }],
    sequences: seqs,
    mediaRefById: new Map([...refs].map((r) => [r, { id: r }])),
  } as unknown as ResolvedProject;
};

const SEQS = {
  "int-combined": { name: "Adam and Gwyn", tracks: ["adam", "gwyn"] },
  "nar-combined": { name: "Narration", tracks: ["narr"] },
};
// narration [0,20) listed FIRST, interview [0,20) second: the same seconds on two clocks
const TWO = project([clip("nar", "nar-combined", 0, 20), clip("int", "int-combined", 0, 20)], SEQS);

/** The tau the cut step's edits address. */
const target = (p: ResolvedProject, spec: CompEditSpec): string => {
  const plan = planCompEdits(p, "C", [spec]);
  const { edits } = plan.steps[0].build(p);
  return (edits[0] as { tauId: string }).tauId;
};

describe("edit-comp cut — two sequences", () => {
  it("refuses a span held by clips of two sequences, naming both", () => {
    expect(() => target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5) })).toThrow(/held by clips of two sequences \("Narration" and "Adam and Gwyn"\) — add "ref"/);
  });

  it("ref by sequence name (any case) picks that sequence's clip", () => {
    expect(target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "adam and gwyn" })).toBe("int");
    expect(target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "Narration" })).toBe("nar");
  });

  it("ref by mediaRef id or prefix", () => {
    expect(target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "int-combined" })).toBe("int");
    expect(target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "int-co" })).toBe("int");
  });

  it("the interior cut carries the clip's ref, so the builder's span fallback stays on it", () => {
    const p = TWO;
    const { edits } = planCompEdits(p, "C", [{ op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "Adam and Gwyn" }]).steps[0].build(p);
    expect(edits).toHaveLength(1);
    expect((edits[0] as { newTaus: { mediaRefId: string }[] }).newTaus.every((t) => t.mediaRefId === "int-combined")).toBe(true);
  });

  it("a span only one sequence holds needs no ref", () => {
    const p = project([clip("nar", "nar-combined", 0, 4), clip("int", "int-combined", 0, 20)], SEQS);
    expect(target(p, { op: "cut", s0: asRef(5), s1: asRef(5.5) })).toBe("int");
  });

  it("an unknown ref is an error, not a silent first match", () => {
    expect(() => target(TWO, { op: "cut", s0: asRef(5), s1: asRef(5.5), ref: "nope" })).toThrow(/names no sequence/);
  });

  it("parses ref, and rejects a non-string one", () => {
    expect(parseCompEditSpecs([{ op: "cut", s0: 1, s1: 2, ref: "Narration" }])).toEqual([{ op: "cut", s0: 1, s1: 2, ref: "Narration" }]);
    expect(() => parseCompEditSpecs([{ op: "cut", s0: 1, s1: 2, ref: 7 }])).toThrow(/ref must be/);
  });

  it("--list tags each clip with its sequence", () => {
    const rc = findComp(TWO, "C");
    const lines = listCompTaus(rc, undefined, sequenceTagger(TWO, rc));
    expect(lines[0]).toContain("[Narration]");
    expect(lines[1]).toContain("[Adam and Gwyn]");
  });
});

describe("edit-comp cut — single sequence is unchanged", () => {
  const ONE = { "seq-combined": { name: "Seq", tracks: ["adam", "don"] } };
  // a regenerated WAV clip (ref in no sequence) holds the same seconds as a sequence clip
  const p = project([clip("w", "wav", 0, 10), clip("a", "seq-combined", 0, 10), clip("b", "seq-combined", 30, 10)], ONE);

  it("first clip in comp order, as before — a ref in no sequence is not a rival", () => {
    expect(target(p, { op: "cut", s0: asRef(5), s1: asRef(5.5) })).toBe("w");
    expect(target(p, { op: "cut", s0: asRef(32), s1: asRef(32.5) })).toBe("b");
  });

  it("--list has no sequence column", () => {
    const rc = findComp(p, "C");
    expect(sequenceTagger(p, rc)).toBeUndefined();
  });
});
