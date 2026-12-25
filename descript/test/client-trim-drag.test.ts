/**
 * client-trim-drag.test.ts — dragging a clip edge on the fold lane: which edge a press grabs, how
 * far it may go, where it snaps, and what is drawn while it moves.
 */
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { layoutSegments } from "../lib/fst/layout.js";
import { atTrimFloor, dragPreview, dragSource, edgeCands, handleHalf, headSpan, outwardRoom, pickEdge, TRIM_MIN, type TrimView } from "../client/trim-drag.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { keptSeg as clip, removedSeg as cut } from "./view-segments.js";

const PXPS = 100;
const view = (segs: ViewSegment[], o: Partial<TrimView> = {}): TrimView & { scrollX: number } => {
  const opts = { pxps: PXPS, collapse: false, ...o };
  return { segs, words: [], refClips: {}, scrollX: 0, ...opts, layout: layoutSegments(segs, opts).layout };
};

// [10,12) kept, 1 s removed, [13,15) kept: x 0..200, 200..300, 300..500
const gap = [clip(10, 12, 0), cut(12, 13), clip(13, 15, 2)];
// the same two clips with nothing drawn between them, so both edges are at x 200
const shared = view(gap, { collapse: true });

describe("which edge a press grabs", () => {
  it("offers the edges in reach, nearest first", () => {
    expect(edgeCands(view(gap), 196)).toEqual([{ segIdx: 0, edge: "end", d: 4 }]);
    expect(edgeCands(view(gap), 250)).toEqual([]);
  });

  it("reaches further when asked", () => {
    expect(edgeCands(view(gap), 170, 40)).toEqual([{ segIdx: 0, edge: "end", d: 30 }]);
  });

  it("offers no edge of a sped clip", () => {
    expect(edgeCands(view([clip(10, 12, 0, { speed: 1.5 })]), 0)).toEqual([]);
  });

  it("at a cut the top half takes the clip on the left and the bottom half the one on the right", () => {
    const cands = edgeCands(shared, 201);
    expect(cands).toHaveLength(2);
    expect(pickEdge(shared.layout, cands, true)).toMatchObject({ segIdx: 0, edge: "end" });
    expect(pickEdge(shared.layout, cands, false)).toMatchObject({ segIdx: 2, edge: "start" });
  });

  it("an edge on its own is grabbed in either half", () => {
    const v = view(gap), cands = edgeCands(v, 200);
    expect(pickEdge(v.layout, cands, false)).toMatchObject({ segIdx: 0, edge: "end" });
    expect(pickEdge(v.layout, [], true)).toBeNull();
  });

  it("draws each handle in the half that grabs it", () => {
    expect(handleHalf(shared, 0, "end")).toBe("top");
    expect(handleHalf(shared, 2, "start")).toBe("bottom");
    expect(handleHalf(view(gap), 0, "end")).toBeNull();
  });
});

describe("how far an edge may be pulled out", () => {
  it("to the next clip's material, however the cut between is drawn", () => {
    expect(outwardRoom(view(gap), 0, "end")).toBe(13);
    expect(outwardRoom(shared, 0, "end")).toBe(13);
    expect(outwardRoom(view(gap), 2, "start")).toBe(12);
  });

  it("across a backward jump, to the nearest clip in source order", () => {
    const v = view([clip(50, 52, 0), { type: "jump", sourceId: "seq", fromSourceTime: asRef(52), toSourceTime: asRef(20), playable: false }, clip(20, 22, 2), clip(5, 8, 4)]);
    expect(outwardRoom(v, 2, "start")).toBe(8);
    expect(outwardRoom(v, 2, "end")).toBe(50);
  });

  it("with no other clip, to where the recording begins and ends on the longest lane", () => {
    const v = view([clip(10, 12, 0)], { refClips: { seq: [[[asSeq(4), asSeq(12)]], [[asSeq(6), asSeq(30)]]] } });
    expect(outwardRoom(v, 0, "start")).toBe(4);
    expect(outwardRoom(v, 0, "end")).toBe(30);
  });

  it("nowhere when nothing is known about the recording", () => {
    expect(outwardRoom(view([clip(10, 12, 0)]), 0, "end")).toBe(12);
  });
});

describe("where the edge goes", () => {
  const end = { segIdx: 0, edge: "end" } as const, start = { segIdx: 2, edge: "start" } as const;

  it("follows the pointer inside the clip", () => {
    expect(dragSource(view(gap), end, 150, true)).toBeCloseTo(11.5);
    expect(dragSource(view(gap), start, 350, true)).toBeCloseTo(13.5);
  });

  it("past the edge keeps the lane's scale, whatever width the removed part is drawn at", () => {
    const v = view([clip(10, 12, 0), cut(12, 42, "collapsed-skip"), clip(42, 44, 2)]);   // 30 s in 150 px
    expect(v.layout[1].w).toBe(150);
    expect(dragSource(v, end, 250, true)).toBeCloseTo(12.5);
    expect(dragSource(v, start, 300, true)).toBeCloseTo(41.5);
  });

  it("stops at the room it has, and at the smallest clip", () => {
    expect(dragSource(view(gap), end, 900, true)).toBe(13);
    expect(dragSource(view(gap), end, -50, true)).toBeCloseTo(10 + TRIM_MIN);
    expect(dragSource(view(gap), start, 900, true)).toBeCloseTo(15 - TRIM_MIN);
  });

  it("snaps to a word edge within 6 px, and not with snapping off", () => {
    const v = view(gap, { words: [{ t: asRef(11.2), e: asRef(11.46), ref: "seq" }] });
    expect(dragSource(v, end, 150, false)).toBe(11.46);
    expect(dragSource(v, end, 154, false)).toBeCloseTo(11.54);   // 8 px away
    expect(dragSource(v, end, 150, true)).toBeCloseTo(11.5);
    const elsewhere = view(gap, { words: [{ t: asRef(11.2), e: asRef(11.46), ref: "narration" }] });
    expect(dragSource(elsewhere, end, 150, false), "another recording's word").toBeCloseTo(11.5);
  });

  it("knows when the drag has crossed the whole clip", () => {
    expect(atTrimFloor(gap[0], "end", 10 + TRIM_MIN)).toBe(true);
    expect(atTrimFloor(gap[0], "end", 10.1)).toBe(false);
    expect(atTrimFloor(gap[0], "start", 12 - TRIM_MIN)).toBe(true);
  });
});

describe("the view drawn during a drag", () => {
  it("pulling an end out grows the clip and shrinks the removed part by as much", () => {
    const v = view(gap), pv = dragPreview(v, { segIdx: 0, edge: "end" }, asRef(12.5))!;
    expect(pv.segs[0]).toMatchObject({ sourceEnd: 12.5, outEnd: 2.5 });
    expect(pv.segs[1]).toMatchObject({ sourceStart: 12.5, sourceEnd: 13 });
    expect(pv.layout[2].x).toBeCloseTo(300);
    expect(pv.scrollX).toBe(0);
  });

  it("a start edge keeps the clip's right side still by moving the scroll", () => {
    const v = view(gap, { collapse: true }), pv = dragPreview(v, { segIdx: 2, edge: "start" }, asRef(12.5))!;
    expect(pv.segs[2]).toMatchObject({ sourceStart: 12.5, outStart: 1.5 });
    const right = (l: { x: number; w: number }) => l.x + l.w;
    expect(right(pv.layout[2]) - pv.scrollX).toBeCloseTo(right(v.layout[2]) - v.scrollX);
  });

  it("leaves the settled view alone", () => {
    const v = view(gap), before = structuredClone(v);
    dragPreview(v, { segIdx: 0, edge: "end" }, asRef(11));
    expect(v).toEqual(before);
  });

  it("has nothing to draw for a segment with no source", () => {
    expect(dragPreview(view([{ type: "silence", playable: true, outStart: asComp(0), outEnd: asComp(1), dur: 1 }]), { segIdx: 0, edge: "end" }, asRef(1))).toBeNull();
  });
});

describe("trimming to the playhead", () => {
  it("takes out what lies between it and the edge, in the clip it is in", () => {
    expect([headSpan(gap, asComp(0.5), "start"), headSpan(gap, asComp(0.5), "end")]).toEqual([[0, 0.5], [0.5, 2]]);
    expect(headSpan(gap, asComp(2.5), "start")).toEqual([2, 2.5]);
  });
  it("says why there is nothing to take", () => {
    expect(headSpan(gap, asComp(0.01), "start")).toBe("the playhead is already at the clip's start");
    expect(headSpan(gap, asComp(99), "end")).toBe("the playhead is not on a clip");
    expect(headSpan([clip(10, 12, 0, { speed: 1.5 })], asComp(0.5), "end")).toEqual(expect.any(String));
  });
});
