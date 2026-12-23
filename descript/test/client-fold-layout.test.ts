/**
 * client-fold-layout.test.ts — the fold lane's widths and its maps between composition time and x.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { compToX, compToXClamped, edgeX, layoutSegments, segAtBiasAfter, segAtX, segForJump, srcAtX, srcToCompAt, xToComp, xToCompHeld, type LayoutSeg } from "../lib/fst/layout.js";

const kept = (outStart: number, outEnd: number, sourceStart = outStart) => ({ type: "kept" as const, playable: true as const, speed: 1, outStart: asComp(outStart), outEnd: asComp(outEnd), sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceStart + outEnd - outStart) });
const removed = (type: "visible-cut" | "collapsed-skip", sourceStart = 0, sourceEnd = 0): LayoutSeg => ({ type, playable: false, sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceEnd) });
const mark = (type: "source-change" | "jump"): LayoutSeg => ({ type, playable: false });
const lay = (segs: LayoutSeg[], pxps = 10, collapse = false) => ({ segs, ...layoutSegments(segs, { pxps, collapse }) });

// x: 0..20 kept, 20..30 removed, 30..50 kept
const v = lay([kept(0, 2), removed("visible-cut", 2, 3), kept(2, 4, 3)]);

describe("widths", () => {
  it("a stretch is as wide as it is long, laid end to end", () => {
    expect(v.layout).toEqual([{ x: 0, w: 20 }, { x: 20, w: 10 }, { x: 30, w: 20 }]);
    expect(v.totalPx).toBe(50);
    expect(layoutSegments([], { pxps: 10, collapse: false })).toEqual({ layout: [], totalPx: 0 });
  });

  it("a collapsed skip grows with zoom between 22 and 150 px, whatever it stands for", () => {
    const width = (pxps: number, secs: number) => lay([removed("collapsed-skip", 0, secs)], pxps).totalPx;
    expect([width(2, 60), width(20, 60), width(20, 9), width(400, 60)]).toEqual([22, 50, 50, 150]);
  });

  it("a source change or jump is 44 px at every zoom", () => {
    expect(lay([mark("source-change"), mark("jump")], 500).totalPx).toBe(88);
  });

  it("collapsed, removed material takes no width", () => {
    expect(lay([kept(0, 2), removed("visible-cut", 2, 3), mark("jump"), kept(2, 4)], 10, true).layout.map((l) => l.w)).toEqual([20, 0, 0, 20]);
  });
});

describe("composition time to x", () => {
  it("hops over removed material; the cut itself belongs to the clip before it", () => {
    expect([compToX(v, asComp(0)), compToX(v, asComp(2)), compToX(v, asComp(2.1))]).toEqual([0, 20, 31]);
  });

  it("says -1 for a time in no segment, and the clamped map takes the nearest edge", () => {
    expect(compToX(v, asComp(9))).toBe(-1);
    expect(compToXClamped(v, asComp(9))).toBe(50);
    expect(compToXClamped(v, asComp(-1))).toBe(0);
    expect(compToXClamped(lay([mark("jump")]), asComp(1))).toBe(-1);
  });
});

describe("source time to composition time", () => {
  const clips = [{ ...kept(0, 2, 10), sourceId: "a" }, { ...kept(2, 4, 13), sourceId: "a" }];
  it("is exact inside a clip, and in removed material the splice before it", () => {
    expect([11, 12.5, 14, 5].map((t) => srcToCompAt(clips, "a", asRef(t)))).toEqual([1, 2, 3, null]);
  });
  it("a source time on a cut plays in the clip that starts there, after the silence between them", () => {
    const parted = [{ ...kept(0, 5, 10), sourceId: "a" }, { ...kept(7, 12, 15), sourceId: "a" }];
    expect([15, 15 - 1e-9, 14.9, 20].map((t) => srcToCompAt(parted, "a", asRef(t)))).toEqual([7, 7 - 1e-9, 4.9, 12]);
  });
  it("inside a sped clip the composition runs slower than the source", () => {
    const sped = [{ ...kept(0, 8, 100), sourceId: "a", sourceEnd: asRef(112), speed: 1.5 }];
    expect([100, 106, 112].map((t) => srcToCompAt(sped, "a", asRef(t)))).toEqual([0, 4, 8]);
  });
});

describe("x to composition time", () => {
  it("inverts compToX over playable material and is null elsewhere", () => {
    expect(xToComp(v, 35)).toBeCloseTo(2.5);
    expect(xToComp(v, 25)).toBeNull();
    expect(xToComp(v, 60)).toBeNull();
  });

  it("held, it never goes back in time as x grows", () => {
    expect(xToCompHeld(v, 25)).toBe(2);
    expect(xToCompHeld(v, 60)).toBe(4);
    expect(xToCompHeld(v, -5)).toBe(0);
    const times = Array.from({ length: 60 }, (_, x) => xToCompHeld(v, x));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(xToCompHeld(lay([]), 5)).toBe(0);
  });
});

describe("which segment", () => {
  it("is drawn at x", () => {
    expect([5, 25, 45, 50].map((x) => segAtX(v.layout, x))).toEqual([0, 1, 2, -1]);
  });

  it("a finding at a cut is about the audio after it", () => {
    expect(segAtBiasAfter(v.segs, asComp(2))).toBe(2);
    expect(segAtBiasAfter(v.segs, asComp(4))).toBe(-1);
  });

  it("a jump off the end selects the clip that starts nearest, and none when nothing plays", () => {
    expect(segForJump(v.segs, asComp(9))).toBe(2);
    expect(segForJump([mark("jump")], asComp(1))).toBe(-1);
  });

  it("has edges and source times", () => {
    expect([edgeX(v.layout, 2, "start"), edgeX(v.layout, 2, "end")]).toEqual([30, 50]);
    const at = (px: number) => srcAtX({ sourceStart: asRef(3), sourceEnd: asRef(5) }, v.layout[2], px);
    expect(at(40)).toBeCloseTo(4);
    expect(at(99)).toBe(5);
  });
});
