import { describe, it, expect } from "vitest";
import { resolve, resolveAll, clip, toSource, toOutput, outEnd, seqToCompMapper, srcOf, trackSegs, clipOut, clipSrc, isSpedSegment, type TrackSeg } from "../lib/coordinate-clock";
import { makeTau } from "../lib/doc-helpers";
import { remapToSequenceTime } from "../lib/resolve-formatted-words";
import type { Tau, TrackTau } from "../lib/types";
import { asSeq, asRef, asTrack, asComp } from "../lib/clock-types";
import { numbers, oneOf, type Next } from "./conversation";

// ─── Helpers ────────────────────────────────────────────────────────────────

const audio = (refId: string, offset: number, duration: number, speed = 1): Tau =>
  makeTau({ text: "x", mediaRefId: refId, offset: asRef(offset), duration, speed });

const spacer = (duration: number): Tau => makeTau({ text: "\n", duration, gain: 0 });

const blocked = (refId: string, offset: number, duration: number): Tau => {
  const t = audio(refId, offset, duration);
  t.isBlocked = true;
  return t;
};

const seg = (outStart: number, refId: string, srcStart: number, srcEnd: number, speed = 1): TrackSeg => ({
  outStart: asSeq(outStart),
  refId,
  srcStart: asTrack(srcStart),
  srcEnd: asTrack(srcEnd),
  speed,
});

// ─── resolve ──────────────────────────────────────────────────────────────────

describe("resolve", () => {
  it("maps a single tau to identity coordinates", () => {
    expect(resolve([audio("R", 0, 10)])).toEqual([seg(0, "R", 0, 10)]);
  });

  it("keeps the source offset (output starts at 0, source at offset)", () => {
    expect(resolve([audio("R", 5, 10)])).toEqual([seg(0, "R", 5, 15)]);
  });

  it("a spacer advances the output clock and emits no seg", () => {
    expect(resolve([audio("R", 0, 2), spacer(1), audio("A", 1, 3)])).toEqual([
      seg(0, "R", 0, 2),
      seg(3, "A", 1, 4), // output starts at 2 (R) + 1 (spacer) = 3
    ]);
  });

  it("speed shortens output but keeps the full source span", () => {
    // R plays source 0..10 at 2x → 5s of output; A then starts at output 5
    expect(resolve([audio("R", 0, 10, 2), audio("A", 100, 4)])).toEqual([seg(0, "R", 0, 10, 2), seg(5, "A", 100, 104)]);
  });

  it("blocked taus emit no seg but still advance the clock", () => {
    expect(resolve([blocked("B", 0, 5), audio("R", 0, 3)])).toEqual([
      seg(5, "R", 0, 3), // B (blocked) ate output 0..5
    ]);
  });
});

// ─── resolveAll (full per-tau partition) ──────────────────────────────────────

describe("resolveAll", () => {
  it("derives resolve exactly — audio slots' segs equal resolve()", () => {
    const taus = [audio("R", 0, 2), spacer(1), blocked("B", 0, 5), audio("A", 1, 3)];
    const audioSegs = resolveAll(taus).flatMap((s) => (s.kind === "audio" ? [s.seg] : []));
    expect(audioSegs).toEqual(resolve(taus));
  });

  it("emits a gap slot for a spacer, tagged with its tau", () => {
    const sp = spacer(1);
    const slots = resolveAll([audio("R", 0, 2), sp, audio("A", 1, 3)]);
    expect(slots).toEqual([
      { kind: "audio", seg: seg(0, "R", 0, 2), tau: expect.anything() },
      { kind: "gap", outStart: 2, outEnd: 3, tau: sp },
      { kind: "audio", seg: seg(3, "A", 1, 4), tau: expect.anything() },
    ]);
  });

  it("a blocked tau becomes a GAP, not kept audio (the FST blocked bug)", () => {
    const b = blocked("B", 0, 5);
    const slots = resolveAll([b, audio("R", 0, 3)]);
    expect(slots[0]).toEqual({ kind: "gap", outStart: 0, outEnd: 5, tau: b });
    expect(slots[1]).toMatchObject({ kind: "audio", seg: seg(5, "R", 0, 3) });
  });

  it("speed shrinks the gap a sped spacer occupies", () => {
    // a 4s spacer at 2x occupies 2s of output (gaps obey /speed too)
    const sp = makeTau({ text: "\n", duration: 4, speed: 2, gain: 0 });
    const slots = resolveAll([sp, audio("R", 0, 3)]);
    expect(slots[0]).toMatchObject({ kind: "gap", outStart: 0, outEnd: 2 });
    expect(slots[1]).toMatchObject({ kind: "audio", seg: seg(2, "R", 0, 3) });
  });

  it("a zero-duration tau emits no slot", () => {
    expect(resolveAll([makeTau({ text: "x", duration: 0 })])).toEqual([]);
  });
});

// ─── clip ───────────────────────────────────────────────────────────────────

describe("clip", () => {
  const full = resolve([audio("R", 0, 2), spacer(1), audio("A", 10, 2)]);
  // full = [ seg(0,R,0,2), seg(3,A,10,12) ]

  it("clip(0, end) is the whole timeline (a=0 → no re-base shift)", () => {
    expect(clip(full, 0, 5)).toEqual(full);
  });

  it("clips inside one seg and re-bases to 0", () => {
    expect(clip([seg(0, "R", 0, 10)], asSeq(2), asSeq(5))).toEqual([seg(0, "R", 2, 5)]);
  });

  it("a range spanning a spacer keeps the gap (two segs, hole between)", () => {
    // window [1,4): R contributes out 0 (src 1..2), A contributes out 2 (src 10..11) → 1s hole at out 1..2
    expect(clip(full, 1, 4)).toEqual([seg(0, "R", 1, 2), seg(2, "A", 10, 11)]);
  });

  it("scales the source range by speed", () => {
    // seg src 0..10 at 2x (output 0..5); clip output [1,3] → source [2,6]
    expect(clip([seg(0, "R", 0, 10, 2)], asSeq(1), asSeq(3))).toEqual([seg(0, "R", 2, 6, 2)]);
  });
});

// ─── toSource (point, down) ────────────────────────────────────────────────────

describe("toSource", () => {
  const segs = resolve([audio("R", 0, 2), spacer(1), audio("A", 1, 3)]);

  it("maps an output time into its source recording", () => {
    expect(toSource(segs, 3.5)).toEqual({ refId: "A", t: 1.5 }); // A starts output 3, src 1
  });

  it("returns null inside a spacer/gap", () => {
    expect(toSource(segs, 2.5)).toBeNull();
  });

  it("a boundary point belongs to the seg starting there", () => {
    expect(toSource(segs, 0)).toEqual({ refId: "R", t: 0 });
    expect(toSource(segs, 3)).toEqual({ refId: "A", t: 1 });
  });

  it("applies speed", () => {
    expect(toSource([seg(0, "R", 0, 10, 2)], asSeq(4))).toEqual({ refId: "R", t: 8 }); // 0 + 4*2
  });
});

// ─── toOutput (point, up — one-to-many) ────────────────────────────────────────

describe("toOutput", () => {
  it("maps a source time up to output time", () => {
    expect(toOutput(resolve([audio("R", 0, 10)]), "R", 4)).toEqual([4]);
  });

  it("inverts speed (divides)", () => {
    expect(toOutput(resolve([audio("R", 0, 10, 2)]), "R", 8)).toEqual([4]); // inverse of toSource above
  });

  it("a reused clip returns multiple output times (one-to-many)", () => {
    // same recording R[0,2) used twice in the edit
    const segs = resolve([audio("R", 0, 2), audio("R", 0, 2)]);
    expect(toOutput(segs, "R", 1)).toEqual([1, 3]);
  });

  it("returns empty for a source instant that was cut", () => {
    // edit keeps R[0,2) then R[5,7); source 3 is in the removed gap
    const segs = resolve([audio("R", 0, 2), audio("R", 5, 2)]);
    expect(toOutput(segs, "R", 3)).toEqual([]);
  });

  it("ignores other recordings", () => {
    const segs = resolve([audio("R", 0, 2), audio("A", 0, 2)]);
    expect(toOutput(segs, "A", 1)).toEqual([3]); // A starts at output 2
  });
});

// ─── the laws of re-timing (docs/text-and-rollup-laws.md) ─────────────────────

describe("re-timing, over made-up timelines", () => {
  /** Clips of two recordings and silences, some sped, some struck; `once`: a track, each stretch of
   *  its one recording played at most once and in order. */
  const timeline = (next: Next, once = false): Tau[] => {
    let at = 0;
    return Array.from({ length: 1 + Math.floor(next() * 6) }, () => {
      const duration = 0.2 + next() * 4, kind = next(), offset = once ? at : next() * 20;
      if (kind < 0.25) return spacer(duration);
      at += duration + (next() < 0.5 ? 0 : next());
      return kind < 0.35 ? blocked("R", offset, duration) : audio(once || next() < 0.5 ? "R" : "A", offset, duration, oneOf(next, [1, 1, 1.5, 2, 3, 0.5]));
    });
  };
  const seeds = Array.from({ length: 300 }, (_, i) => i);

  it("a time that plays maps down to its recording and back to itself; a window of the timeline maps as the whole", () => {
    for (const seed of seeds) {
      const next = numbers(seed), segs = resolve(timeline(next));
      const lo = next() * 5, hi = lo + next() * 10, windowed = clip(segs, lo, hi);
      for (const s of segs) {
        const t = s.outStart + next() * (outEnd(s) - s.outStart) * 0.99, src = toSource(segs, t)!;
        expect(Math.min(...toOutput(segs, src.refId, src.t).map((o) => Math.abs(o - t))), `seed ${seed} at ${t}`).toBeLessThan(1e-9);
        if (t < lo + 0.01 || t > hi - 0.01) continue;
        const inside = toSource(windowed, t - lo)!;
        expect([inside.refId, Math.abs(inside.t - src.t) < 1e-9], `seed ${seed} at ${t}`).toEqual([src.refId, true]);
      }
    }
  });

  it("a track's words keep their number and their order, each lasts as long as its clip's speed makes it, and maps back", () => {
    for (const seed of seeds) {
      const next = numbers(seed), taus = timeline(next, true) as TrackTau[], segs = trackSegs(taus);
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

// ─── tricky speed cases ───────────────────────────────────────────────────────

describe("tricky speed cases", () => {
  it("REGRESSION GUARD: source delta scales by speed (the dropped-/speed bug)", () => {
    // The inline bypass sites computed `offset + (out - outStart)` with no speed.
    // At 2x, output 4 must be source 108, NOT the buggy 104.
    const segs = resolve([audio("R", 100, 10, 2)]);
    expect(toSource(segs, 4)).toEqual({ refId: "R", t: 108 });
    expect(clip(segs, 1, 3)).toEqual([seg(0, "R", 102, 106, 2)]); // buggy would be 101..103
  });

  it("speed < 1 stretches: output is LONGER than source", () => {
    // 2s of source at 0.5x → 4s of output; A then starts at output 4
    const segs = resolve([audio("R", 0, 2, 0.5), audio("A", 0, 1)]);
    expect(segs).toEqual([seg(0, "R", 0, 2, 0.5), seg(4, "A", 0, 1)]);
    expect(toSource(segs, 3)).toEqual({ refId: "R", t: 1.5 }); // 0 + 3*0.5
    expect(toOutput(segs, "R", 1.5)).toEqual([3]);
  });

  it("several different speeds accumulate output positions correctly", () => {
    const segs = resolve([audio("A", 0, 10, 2), audio("B", 0, 6, 3), audio("C", 0, 4, 1)]);
    expect(segs).toEqual([
      seg(0, "A", 0, 10, 2), // outEnd 5
      seg(5, "B", 0, 6, 3), //  outEnd 7
      seg(7, "C", 0, 4, 1), //  outEnd 11
    ]);
    expect(toSource(segs, 6)).toEqual({ refId: "B", t: 3 }); // 0 + (6-5)*3
    expect(toSource(segs, 8)).toEqual({ refId: "C", t: 1 }); // 0 + (8-7)*1
  });

  it("a clip straddling a speed-change boundary cuts each side at its own rate", () => {
    const segs = resolve([audio("R", 0, 4, 1), audio("A", 0, 4, 2)]); // R out 0..4, A out 4..6
    expect(clip(segs, 3, 5)).toEqual([
      seg(0, "R", 3, 4, 1), // 1s of output, 1s of source (1x)
      seg(1, "A", 0, 2, 2), // 1s of output, 2s of source (2x)
    ]);
  });

  it("the exact outEnd of a sped seg is exclusive (half-open)", () => {
    const single = resolve([audio("R", 0, 10, 2)]); // outEnd 5
    expect(toSource(single, 5)).toBeNull(); // 5 == outEnd → not this seg, no seg after
    expect(clip(single, 5, 10)).toEqual([]); // nothing at/after outEnd
    expect(toSource(single, 4.999)).toEqual({ refId: "R", t: 9.998 }); // just inside still maps

    // but with a seg starting exactly there, the boundary belongs to the NEXT seg
    const adjacent = resolve([audio("R", 0, 10, 2), audio("A", 0, 4, 2)]); // R outEnd 5, A starts 5
    expect(toSource(adjacent, 5)).toEqual({ refId: "A", t: 0 });
  });
});

// ─── outEnd ────────────────────────────────────────────────────────────────────

describe("outEnd", () => {
  it("accounts for speed", () => {
    expect(outEnd(seg(0, "R", 0, 10, 2))).toBe(5);
    expect(outEnd(seg(3, "R", 0, 10))).toBe(13);
  });
});

// ─── seqToCompMapper (extracted from the two inline fst-serve closures) ────────

describe("seqToCompMapper", () => {
  // a comp whose taus cite the combined-sequence ref "SEQ": audio [0,10) | spacer 2 | audio [12,20)
  const compTaus = () => [audio("SEQ", 0, 10), spacer(2), audio("SEQ", 12, 8)];

  it("toComp maps a covered sequence offset to comp time (identity here)", () => {
    const { toComp } = seqToCompMapper(compTaus(), "SEQ");
    expect(toComp(asSeq(5))).toBeCloseTo(5, 6);
    expect(toComp(asSeq(15))).toBeCloseTo(15, 6); // second clip: starts[2]=12 + (15-12) = 15
  });

  it("toComp is null inside cut material (the redacted gap)", () => {
    const { toComp } = seqToCompMapper(compTaus(), "SEQ");
    expect(toComp(asSeq(11))).toBeNull(); // between [0,10) and [12,20)
  });

  it("toComp respects speed (a sped clip compresses comp time)", () => {
    const { toComp } = seqToCompMapper([audio("SEQ", 0, 10, 2)], "SEQ");
    expect(toComp(asSeq(6))).toBeCloseTo(3, 6); // starts[0]=0 + (6-0)/2
  });

  it("a mismatched seqRefId maps nothing", () => {
    const { toComp } = seqToCompMapper(compTaus(), "OTHER");
    expect(toComp(asSeq(5))).toBeNull();
    expect(seqToCompMapper(compTaus(), undefined).toComp(asSeq(5))).toBeNull();
  });

  it("toCompClamped falls back to the nearest kept-tau edge, flagged outside", () => {
    const { toCompClamped } = seqToCompMapper(compTaus(), "SEQ");
    expect(toCompClamped(asSeq(5))).toEqual({ compTime: 5, outside: false }); // exact
    expect(toCompClamped(asSeq(10.6))).toEqual({ compTime: 10, outside: true }); // nearer the left clip's end (10)
    expect(toCompClamped(asSeq(11.6))).toEqual({ compTime: 12, outside: true }); // nearer the right clip's start (12)
  });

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

// ─── One instant of one clip ──────────────────────────────────────────────────

describe("clipOut / clipSrc / isSpedSegment", () => {
  it("say when a clip plays an instant, and back, a stored speed of 0 read as 1", () => {
    for (const [speed, plays] of [[undefined, 12], [1, 12], [2, 11], [0, 12]] as const) {
      const a = { offset: asRef(5), speed };
      expect([speed, clipOut(a, asComp(10), asRef(7))]).toEqual([speed, plays]);
      expect([speed, clipSrc(a, asComp(10), asComp(plays))]).toEqual([speed, 7]);
    }
  });

  it("a speed off 1 only by rounding is no change of speed", () => {
    expect([undefined, 0, 1, 1 + 1e-9, 1.01, 2].map((speed) => isSpedSegment({ speed }))).toEqual([false, false, false, false, true, true]);
  });
});
