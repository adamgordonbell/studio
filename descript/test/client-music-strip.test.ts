/** client-music-strip.test.ts — the strip that says where there is music while cutting: what is in it at a scroll and a
 *  zoom, and which place in which bed an x is. */
import { describe, expect, it } from "vitest";
import { ASIDE_W, BOX_LEAST, stripAt, stripFrame, type StripView } from "../client/music-strip.js";
import { asComp } from "../lib/clock-types.js";
import { layoutSegments } from "../lib/fst/layout.js";
import type { KeptSegment } from "../lib/fst/types.js";

/** two clips of 50 s, one after the other */
const segs = [0, 50].map((t) => ({ type: "kept", playable: true, outStart: asComp(t), outEnd: asComp(t + 50) }) as unknown as KeptSegment);
const view = (pxps: number, scrollX = 0): StripView => ({ segs, layout: layoutSegments(segs, { pxps, collapse: false }).layout, scrollX });
const bed = (start: number, end: number) => ({ id: `b${start}`, start: asComp(start), end: asComp(end) });
const beds = [bed(5, 15), bed(45, 55), bed(97, 104)];

describe("the strip", () => {
  it("has each bed over the words it is under, one past the last word up to the end", () => {
    const f = stripFrame(view(10), beds, 1000);
    expect(f.boxes.map((b) => [b.x, b.w])).toEqual([[50, 100], [450, 100], [970, 30]]);
    expect([f.before, f.after]).toEqual([null, null]);
  });
  it("names the nearest bed out of view on each side", () => {
    const f = stripFrame(view(100, 2000), beds, 1000);
    expect([f.boxes, f.before?.id, f.after?.id]).toEqual([[], "b5", "b45"]);
    expect(stripAt(view(100, 2000), f, 10)?.t).toBe(5);
    expect(stripAt(view(100, 2000), f, 995)?.t).toBe(45);
    expect(stripAt(view(100, 2000), f, ASIDE_W + 50)).toBeNull();
  });
  it("a bed too short to see is still there to hit, inside the strip", () => {
    const v = view(0.2), f = stripFrame(v, [bed(20, 25), bed(100, 104)], 20);
    expect(f.boxes.map((b) => [b.x, b.w])).toEqual([[4, BOX_LEAST], [20 - BOX_LEAST, BOX_LEAST]]);
    expect(stripAt(v, f, 5)?.bed.id).toBe("b20");
  });
  it("a click is the place in the bed, never outside it", () => {
    const v = view(10), f = stripFrame(v, beds, 1000);
    expect(stripAt(v, f, 100)).toMatchObject({ bed: { id: "b5" }, t: 10 });
    expect(stripAt(v, f, 48)?.t).toBe(5);
    expect(stripAt(v, f, 300)).toBeNull();
  });
});
