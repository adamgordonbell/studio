/** What the laws leave open (clock-laws.test.ts): which clip has an instant a hair from a cut, and a stretch
 *  taken by sequence order. */
import { describe, it, expect } from "vitest";
import { compSegs, type Seg, toSource, toOutput, seqToCompMapper, isSpedSegment } from "../lib/coordinate-clock";
import { makeTau } from "../lib/doc-helpers";
import type { Tau } from "../lib/types";
import { asSeq, asRef } from "../lib/clock-types";

// ─── Helpers ────────────────────────────────────────────────────────────────

const audio = (refId: string, offset: number, duration: number, speed = 1): Tau =>
  makeTau({ text: "x", mediaRefId: refId, offset: asRef(offset), duration, speed });

const spacer = (duration: number): Tau => makeTau({ text: "\n", duration, gain: 0 });

/** A composition's pieces, on plain seconds: these cases are about the arithmetic. */
const resolve = (taus: Tau[]): Seg[] => compSegs(taus);

// ─── who has an instant near a cut ────────────────────────────────────────────

describe("half a millisecond before a cut", () => {
  const segs = resolve([audio("R", 0, 10), audio("R", 50, 10)]); // cut at output 10
  it("a time on the timeline is still the clip that ends there; a word's start is the next clip's", () => {
    expect(toSource(segs, 9.9995)?.t).toBeCloseTo(9.9995, 9);
    expect(toOutput(segs, "R", 9.9995), "the word is the next clip's, and that one starts elsewhere").toEqual([]);
    expect(toOutput(segs, "R", 49.9995)[0]).toBeCloseTo(9.9995, 9);
  });
  it("but float noise is the cut itself, to a mapper", () => {
    const { toComp } = seqToCompMapper([audio("SEQ", 0, 10), spacer(2), audio("SEQ", 10, 10)], "SEQ");
    expect(toComp(asSeq(10 - 1e-9))).toBeCloseTo(12, 6);
  });
});

// ─── seqToCompMapper (extracted from the two inline fst-serve closures) ────────

describe("seqToCompMapper", () => {
  it("stretchToComp gives the part of a stretch that plays, wherever its ends are", () => {
    const { stretchToComp } = seqToCompMapper([audio("SEQ", 100, 10), audio("SEQ", 120, 8)], "SEQ");
    expect(stretchToComp(asSeq(102), asSeq(104))).toEqual({ start: 2, end: 4 });
    expect(stretchToComp(asSeq(50), asSeq(300)), "both ends cut").toEqual({ start: 0, end: 18 });
    expect(stretchToComp(asSeq(112), asSeq(121)), "starts in the cut").toEqual({ start: 10, end: 11 });
    expect(stretchToComp(asSeq(111), asSeq(119)), "all of it cut").toBeNull();
  });
  it("stretchToComp goes by sequence order when the clips play out of order", () => {
    const { stretchToComp } = seqToCompMapper([audio("SEQ", 120, 8), audio("SEQ", 100, 10)], "SEQ");
    expect(stretchToComp(asSeq(105), asSeq(121))).toEqual({ start: 13, end: 1 });
  });
});

describe("isSpedSegment", () => {
  it("a speed off 1 only by rounding is no change of speed", () => {
    expect([undefined, 0, 1, 1 + 1e-9, 1.01, 2].map((speed) => isSpedSegment({ speed }))).toEqual([false, false, false, false, true, true]);
  });
});
