/** client-edge-keys.test.ts — which clip edge ↑ ↓ go to, and where ← → move it. */
import { describe, expect, it } from "vitest";
import { HAIR, nextEdge, nudge } from "../client/edge-keys.js";
import { asComp, asRef } from "../lib/clock-types.js";
import { keptSeg as clip, removedSeg as cut } from "./view-segments.js";

// [10,12) plays 0..2, 1 s removed, [13,15) plays 2..4
const segs = [clip(10, 12, 0), cut(12, 13), clip(13, 15, 2)];
const v = { segs, collapse: false, refClips: {} };
const words = [{ t: 10.2, e: 10.6 }, { t: 11, e: 11.5 }, { t: 12.1, e: 12.4 }, { t: 12.6, e: 12.9 }, { t: 13.3, e: 13.8 }];
const end = { segIdx: 0, edge: "end" } as const, start = { segIdx: 2, edge: "start" } as const;

describe("the next edge", () => {
  it("stops at both sides of a cut, the left clip first", () => {
    const a = nextEdge(segs, { tauId: "t10", edge: "end" }, asComp(0), 1);
    expect(a).toEqual({ tauId: "t13", edge: "start", segIdx: 2 });
    expect(nextEdge(segs, a, asComp(0), -1)).toMatchObject({ tauId: "t10", edge: "end" });
  });
  it("starts from the playhead when none is picked, or the picked clip is gone", () => {
    expect(nextEdge(segs, null, asComp(1), 1)).toMatchObject({ tauId: "t10", edge: "end" });
    expect(nextEdge(segs, { tauId: "gone", edge: "end" }, asComp(3), -1)).toMatchObject({ tauId: "t13", edge: "start" });
  });
  it("ends at the last, and passes over a sped clip", () => {
    expect(nextEdge(segs, { tauId: "t13", edge: "end" }, asComp(0), 1)).toBeNull();
    expect(nextEdge([clip(10, 12, 0, { speed: 1.5 }), clip(13, 15, 2)], null, asComp(-1), 1)).toMatchObject({ tauId: "t13", edge: "start" });
  });
});

describe("an arrow", () => {
  it("takes a clip's end to word ends and its start to word starts", () => {
    expect([nudge(v, end, asRef(12), -1, words, false), nudge(v, end, asRef(12), 1, words, false)]).toEqual([11.5, 12.4]);
    expect([nudge(v, start, asRef(13), -1, words, false), nudge(v, start, asRef(13), 1, words, false)]).toEqual([12.6, 13.3]);
  });
  it("goes on from where the run is, not from the clip", () => {
    expect(nudge(v, end, asRef(12.4), 1, words, false)).toBeCloseTo(12.9);
  });
  it("stops where the next clip begins, then says so", () => {
    expect(nudge(v, end, asRef(12.9), 1, words, false)).toBe(13);
    expect(nudge(v, end, asRef(13), 1, words, false)).toMatch(/nothing more/);
  });
  it("⌥ moves a hair", () => {
    expect(nudge(v, end, asRef(12), -1, words, true)).toBeCloseTo(12 - HAIR);
  });
  it("never removes the clip", () => {
    expect(nudge(v, end, asRef(10.06), -1, words, true)).toMatch(/press Delete/);
    expect(nudge(v, end, asRef(10.6), -1, words, false)).toMatch(/no more words/);
  });
});
