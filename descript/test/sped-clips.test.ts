import { asComp, asSeq } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { isSped, roomAround, spedClipOf, spedInComp, spedInSource } from "../lib/fst/sped-clips";

const segs = [
  { type: "kept", tauId: "a", sourceId: "r", outStart: asComp(0), outEnd: asComp(10), sourceStart: asSeq(100), sourceEnd: asSeq(110), speed: 1 },
  { type: "visible-cut", sourceId: "r", sourceStart: asSeq(110), sourceEnd: asSeq(112) },
  // 12 source seconds at 1.5x: 8 seconds of composition
  { type: "kept", tauId: "b", sourceId: "r", outStart: asComp(10), outEnd: asComp(18), sourceStart: asSeq(112), sourceEnd: asSeq(124), speed: 1.5 },
  { type: "kept", tauId: "c", sourceId: "r", outStart: asComp(18), outEnd: asComp(20), sourceStart: asSeq(130), sourceEnd: asSeq(132) },
];

describe("sped clips", () => {
  it("a clip at speed 1, or with none given, is not sped", () => {
    expect(segs.map(isSped)).toEqual([false, false, true, false]);
  });

  it("each clock has its own span of the same clip", () => {
    expect(spedInComp(segs)).toEqual([[10, 18]]);
    expect(spedInSource(segs, "r")).toEqual([[112, 124]]);
    expect(spedInSource(segs, "other")).toEqual([]);
  });

  it("a gesture runs up to a sped clip from either side and never starts in one", () => {
    const sped = spedInComp(segs);
    expect(roomAround(sped, 4)).toEqual([-Infinity, 10]);
    expect(roomAround(sped, 19)).toEqual([18, Infinity]);
    expect(roomAround(sped, 12)).toBeNull();
    expect(roomAround(sped, 10)).toEqual([-Infinity, 10]);
    expect(roomAround(sped, 18)).toEqual([18, Infinity]);
    expect(roomAround([], 5)).toEqual([-Infinity, Infinity]);
  });

  it("a finding is on the clip it names, else on the one under its time", () => {
    expect(spedClipOf(segs, { tauIds: ["b"], t0: 5 })?.tauId).toBe("b");
    expect(spedClipOf(segs, { tauIds: ["a"], t0: 12 })).toBeNull();
    expect(spedClipOf(segs, { t0: 9.5, t1: 10.5 })?.tauId).toBe("b");
    expect(spedClipOf(segs, { t0: 18, t1: 18.4 })).toBeNull();
    expect(spedClipOf(segs, { t0: 12 })?.tauId).toBe("b");
    expect(spedClipOf(segs, { t0: null })).toBeNull();
    expect(spedClipOf(segs, { tauIds: ["gone"], t0: 12 })?.tauId).toBe("b");
  });
});
