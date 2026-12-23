/**
 * client-lane-geometry.test.ts — the source panel's window, cut lines and grab targets. The rule
 * that matters most: nothing lets a drag into a spacer or a sped clip.
 */
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { bandAt, clipCuts, edgeAt, edgeRange, focusedWindow, labelsInView, laneAtY, laneCuts, lockedWindow, rawUnderGap, srcAnchor, srcRulerStep, timeAtX, type Lanes } from "../client/lane-geometry.js";
import { layoutSegments } from "../lib/fst/layout.js";
import type { SegLike } from "../client/store.js";

const clip = (sourceStart: number, sourceEnd: number, outStart: number, o: Partial<SegLike> = {}): SegLike => ({
  type: "kept", playable: true, sourceId: "seq", sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceEnd), outStart: asComp(outStart), outEnd: asComp(outStart + sourceEnd - sourceStart), ...o,
});
const WIDTH = 1000;   // over 10 s: 100 px a second
/** Two lanes of 100 px under a 50 px ruler, showing 0-10 s. Lane 0 has audio 0-4, 5-7 and 8-10. */
const lanes = (o: Partial<Lanes> = {}): Lanes => ({
  NT: 2, cssH: 250, rulerCss: 50, win: { w0: asSeq(0), w1: asSeq(10) }, sped: [],
  taus: [[[0, 4], [5, 7], [8, 10]], [[0, 10]]], gapKinds: [["redact", "insert"], []],
  laneCuts: [[4, 5, 7, 8], []], ...o,
});

describe("the window", () => {
  const segs = [clip(100, 110, 0), clip(200, 210, 10)];
  const fold = (scrollX: number) => ({ segs, layout: layoutSegments(segs, { pxps: 100, collapse: false }).layout, pxps: 100, scrollX });

  it("puts both playheads at the same x while the fold lane shows its own", () => {
    const v = fold(200), w = lockedWindow(v, segs[0], asComp(5), 500, WIDTH);
    expect(w).toEqual({ w0: 102, w1: 112 });
    expect(timeAtX(w, 500 - v.scrollX, WIDTH)).toBe(srcAnchor(segs, segs[0], asComp(5)));
  });

  it("follows what the fold lane shows when the playhead is off screen", () => {
    expect(lockedWindow(fold(1000), segs[1], asComp(1), 100, WIDTH).w0).toBe(200);
  });

  it("falls back to the playhead when no clip is on screen", () => {
    expect(lockedWindow(fold(9000), segs[0], asComp(5), 500, WIDTH)).toEqual({ w0: 100, w1: 110 });
  });

  it("focused, is centred at its own zoom and never starts before zero", () => {
    expect(focusedWindow(asSeq(50), 100, WIDTH)).toEqual({ w0: 45, w1: 55 });
    expect(focusedWindow(asSeq(1), 100, WIDTH)).toEqual({ w0: 0, w1: 10 });
  });

  it("the playhead's source time comes from whichever clip holds it", () => {
    expect(srcAnchor(segs, segs[1], asComp(3))).toBe(103);
    expect(srcAnchor(segs, segs[0], asComp(99))).toBe(110);   // in none: held to the selected clip
    expect(srcAnchor([segs[0], clip(5, 9, 10, { sourceId: "other" })], segs[0], asComp(12))).toBe(110);
  });

  it("inside a sped clip the source runs at its speed", () => {
    const sped = [clip(100, 112, 0, { speed: 1.5, outEnd: asComp(8) }), clip(200, 210, 8)];   // 12 s of source in 8 s
    expect(srcAnchor(sped, sped[0], asComp(4))).toBe(106);
    expect(srcAnchor(sped, sped[1], asComp(4))).toBe(106);
    // playhead off screen: the panel shows the source under the middle of the view, 600 px in = 6 s = 109 s
    const v = { segs: sped, layout: layoutSegments(sped, { pxps: 100, collapse: false }).layout, pxps: 100, scrollX: 100 };
    expect(timeAtX(lockedWindow(v, sped[0], asComp(12), 1200, WIDTH), 500, WIDTH)).toBe(109);
  });

  it("ruler steps grow with the window", () => {
    expect([10, 11, 120, 3600, 5400].map(srcRulerStep)).toEqual([1, 2, 5, 300, 600]);
  });

  it("knows whether a label shows", () => {
    const at = [{ start: 1, end: 2 }, { start: 8, end: 9 }];
    expect([labelsInView(at, { w0: asSeq(2), w1: asSeq(3) }), labelsInView(at, { w0: asSeq(3), w1: asSeq(7) }), labelsInView([], { w0: asSeq(0), w1: asSeq(9) })]).toEqual([true, false, false]);
  });
});

describe("cut lines", () => {
  const segs = [clip(1, 4, 0), clip(4, 6, 3), clip(2, 3, 9, { sourceId: "other" })];
  const win = { w0: asSeq(0), w1: asSeq(5) };

  it("are the clip edges of this recording in the window, each once", () => {
    expect(clipCuts(segs, "seq", win)).toEqual([1, 4]);
  });

  it("a lane adds the ends of its own audio, and skips clip edges it is silent at", () => {
    expect(laneCuts(segs, "seq", [[0, 3], [3.5, 9]], win)).toEqual([0, 1, 3, 3.5, 4]);
    expect(laneCuts(segs, "seq", [[0, 3]], win)).toEqual([0, 1, 3]);
  });

  it("none inside a sped clip", () => {
    expect(laneCuts([clip(1, 4, 0, { speed: 1.5 })], "seq", [[0, 2], [3, 5]], win)).toEqual([0, 1, 4, 5]);
  });
});

describe("where a drag from a cut line may go", () => {
  it("into removed audio on one side, through the audio on the other", () => {
    expect(edgeRange(lanes(), 0, 4)).toEqual({ lane: 0, cut: 4, lo: 0, hi: 5, gapDir: 1 });
    expect(edgeRange(lanes(), 0, 5)).toEqual({ lane: 0, cut: 5, lo: 4, hi: 7, gapDir: -1 });
  });

  it("never into a spacer", () => {
    expect(edgeRange(lanes(), 0, 7)).toEqual({ lane: 0, cut: 7, lo: 5, hi: 7, gapDir: 0 });
    expect(edgeRange(lanes(), 0, 8)).toEqual({ lane: 0, cut: 8, lo: 8, hi: 10, gapDir: 0 });
    expect(edgeRange(lanes({ gapKinds: undefined }), 0, 4)?.gapDir).toBe(0);
  });

  it("inside audio, to either end of it", () => {
    expect(edgeRange(lanes(), 1, 3)).toEqual({ lane: 1, cut: 3, lo: 0, hi: 10, gapDir: 0 });
  });

  it("where two stretches meet, across both; where there is no audio, nowhere", () => {
    expect(edgeRange(lanes({ taus: [[[0, 4], [4, 7]]] }), 0, 4)).toMatchObject({ lo: 0, hi: 7, gapDir: 0 });
    expect(edgeRange(lanes(), 0, 4.5)).toBeNull();
  });
});

describe("what is under the pointer", () => {
  it("a lane, or none over the ruler and below the last", () => {
    expect([49, 50, 149, 150, 250].map((y) => laneAtY(lanes(), y))).toEqual([-1, 0, 0, 1, -1]);
  });

  it("the nearest cut line within 7 px, on that lane only", () => {
    expect(edgeAt(lanes(), 406, 100, WIDTH)?.cut).toBe(4);
    expect(edgeAt(lanes(), 408, 100, WIDTH)).toBeNull();
    expect(edgeAt(lanes(), 400, 200, WIDTH)).toBeNull();
  });

  it("holds a drag clear of a sped clip", () => {
    expect(edgeAt(lanes({ sped: [[1, 2]] }), 400, 100, WIDTH)).toMatchObject({ lo: 2, hi: 5 });
    expect(edgeAt(lanes({ sped: [[3, 4.5]] }), 400, 100, WIDTH)).toBeNull();
  });

  it("a gap, unless a sped clip plays over it", () => {
    expect(bandAt(lanes(), 450, 100, WIDTH)).toEqual({ lane: 0, gl: 4, gr: 5 });
    expect(bandAt(lanes(), 300, 100, WIDTH)).toBeNull();
    expect(bandAt(lanes({ sped: [[4.5, 6]] }), 450, 100, WIDTH)).toBeNull();
  });

  it("the file span a removed band hides", () => {
    const removed = [{ seq: [4, 5] as [number, number], raw: [40, 41] as [number, number] }, { seq: [8, 9] as [number, number], raw: null }];
    expect(rawUnderGap(removed, 4, 5)).toEqual([40, 41]);
    expect(rawUnderGap(removed, 8, 9)).toBeNull();
    expect(rawUnderGap(undefined, 4, 5)).toBeNull();
  });
});
