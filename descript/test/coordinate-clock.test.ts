/** What the laws leave open (clock-laws.test.ts): which clip has an instant a hair from a cut, and a stretch
 *  taken by sequence order; and the law of a track's words. */
import { describe, it, expect } from "vitest";
import { compSegs, type Seg, toSource, toOutput, seqToCompMapper, srcOf, trackSegs, asTrackTau, isSpedSegment } from "../lib/coordinate-clock";
import { makeTau } from "../lib/doc-helpers";
import { remapToSequenceTime } from "../lib/resolve-formatted-words";
import type { Tau, TrackTau } from "../lib/types";
import { asSeq, asRef, asTrack } from "../lib/clock-types";
import { numbers, oneOf, type Next } from "./conversation";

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

// ─── the laws of re-timing (docs/text-and-rollup-laws.md) ─────────────────────

describe("a track's words, over made-up timelines", () => {
  /** Clips and silences, some sped, some struck, each stretch of the recording played at most once and in order. */
  const scene = (next: Next): TrackTau[] => {
    let at = 0;
    return Array.from({ length: 1 + Math.floor(next() * 6) }, () => {
      const duration = 0.2 + next() * 4, kind = next(), offset = at;
      if (kind < 0.25) return asTrackTau(spacer(duration));
      at += duration + (next() < 0.5 ? 0 : next());
      return asTrackTau(kind < 0.35 ? { ...audio("R", offset, duration), isBlocked: true } : audio("R", offset, duration, oneOf(next, [1, 1, 1.5, 2, 3, 0.5])));
    });
  };
  const seeds = Array.from({ length: 300 }, (_, i) => i);

  it("a track's words keep their number and their order, each lasts as long as its clip's speed makes it, and maps back", () => {
    for (const seed of seeds) {
      const next = numbers(seed), taus = scene(next), segs = trackSegs(taus);
      const words = segs.flatMap((s) => [0.1, 0.4, 0.7].map((f) => ({ startTime: asTrack(s.srcStart + f * (s.srcEnd - s.srcStart)), endTime: asTrack(s.srcStart + (f + 0.2) * (s.srcEnd - s.srcStart)), seg: s })));
      const placed = remapToSequenceTime(words, taus);
      expect(placed.length).toBe(words.length);
      for (const [i, w] of placed.entries()) {
        const was = words[i], s = was.seg;
        expect(i === 0 || placed[i - 1].endTime <= w.startTime + 1e-9, `seed ${seed} word ${i}`).toBe(true);
        expect(w.endTime - w.startTime, `seed ${seed} word ${i}`).toBeCloseTo((was.endTime - was.startTime) / s.speed, 2);
        expect(Math.abs(srcOf(s, w.startTime) - was.startTime), `seed ${seed} word ${i}`).toBeLessThan(0.004); // a clip within 1 ms of its place counts as in place
      }
    }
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
