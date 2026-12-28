/**
 * client-space-drag.test.ts — the space between two clips: which one a place on the lane means, how long a
 * drag or a key makes it, the lane while it changes, and the right-click menu's rows.
 */
import { describe, expect, it } from "vitest";
import { asComp, asRef } from "../lib/clock-types.js";
import { layoutSegments } from "../lib/fst/layout.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { dragSpace, gapBefore, menuRows, spaceBeside, spaceGrip, spacePreview, spaceStart, spotAt, stepSpace, type HeldSpace, type SpotAt } from "../client/space-drag.js";
import { keptSeg as clip, removedSeg as cut, spaceSeg } from "./view-segments.js";

const view = (segs: ViewSegment[], o: { pxps?: number; collapse?: boolean } = {}) => {
  const opts = { pxps: 100, collapse: true, ...o };
  return { segs, scrollX: 0, ...opts, layout: layoutSegments(segs, opts).layout };
};
// [10,12) kept, 1 s removed, [13,15) kept; and the same with 0.5 s of space for the cut
const join = [clip(10, 12, 0), cut(12, 13), clip(13, 15, 2)], spaced = [clip(10, 12, 0), spaceSeg("g", 2, 0.5), clip(13, 15, 2.5)];
const struck: ViewSegment = { type: "struck", tauId: "s", at: asComp(2), drawn: 1, text: "", playable: false };
const held = (o: Partial<HeldSpace> = {}): HeldSpace => ({ at: { before: "t13" }, was: 0, seconds: 0, side: "end", ...o });
const spans = (v: { segs: readonly ViewSegment[] } | null) => v?.segs.map((s) => (s.playable ? [s.type, s.outStart, s.outEnd] : [s.type]));

describe("the space at an edge", () => {
  it("is named by the clip after the join, from either side of it", () => {
    expect(spaceBeside(join, { segIdx: 0, edge: "end" })).toEqual({ before: "t13" });
    expect(spaceBeside(join, { segIdx: 2, edge: "start" })).toEqual({ before: "t13" });
  });
  it("or by itself, once there is one", () => {
    expect(spaceBeside(spaced, { segIdx: 0, edge: "end" })).toEqual({ gap: "g" });
    expect(gapBefore(spaced, "t13")).toBe(spaced[1]);
    expect(gapBefore(join, "t13")).toBeNull();
  });
  it("there is none before the first clip or after the last", () => {
    expect(spaceBeside(join, { segIdx: 0, edge: "start" })).toBeNull();
    expect(spaceBeside(join, { segIdx: 2, edge: "end" })).toBeNull();
  });
  it("starts where the clip before it ends", () => {
    expect([spaceStart(join, { before: "t13" }), spaceStart(spaced, { gap: "g" }), spaceStart(join, { gap: "gone" })]).toEqual([2, 2, null]);
  });
});

describe("how long it gets", () => {
  it("as far as it is dragged, to a hundredth, and no longer than a pause may be", () => {
    const g = { at: { before: "t13" }, was: 0, side: "end" } as const;
    expect([37.4, 5, -40, 9000].map((px) => dragSpace(g, px, 100).seconds)).toEqual([0.37, 0, 0, 5]);
  });
  it("its start is dragged the other way", () => {
    const g = { at: { gap: "g" }, was: 0.5, side: "start" } as const;
    expect([-25, 25, 48].map((px) => dragSpace(g, px, 100).seconds)).toEqual([0.75, 0.25, 0]);
  });
  it("a key at a time, down to none", () => {
    const up = stepSpace(stepSpace(held(), 1), 1);
    expect(up.seconds).toBe(0.5);
    expect(stepSpace(held({ was: 0.6, seconds: 0.6 }), -1).seconds).toBe(0.35);
    expect(stepSpace(stepSpace(up, -1), -1).seconds).toBe(0);
    expect(stepSpace(held(), -1).seconds).toBe(0);
  });
});

describe("the lane while it changes", () => {
  it("a new one takes the place of what was cut there, and all after it plays later", () => {
    const p = spacePreview(view(join), held({ seconds: 0.5 }));
    expect(spans(p)).toEqual([["kept", 0, 2], ["silence", 2, 2.5], ["kept", 2.5, 4.5]]);
    expect(p?.gapIdx).toBe(1);
  });
  it("is the lane the edit then draws", () => {
    expect(spacePreview(view(join), held({ seconds: 0.5 }))?.layout).toEqual(view(spaced).layout);
    expect(spans(spacePreview(view(spaced), held({ at: { gap: "g" }, was: 0.5, seconds: 1 })))).toEqual([["kept", 0, 2], ["silence", 2, 3], ["kept", 3, 5]]);
  });
  it("a struck clip at the join stays", () => {
    expect(spans(spacePreview(view([join[0], struck, join[2]]), held({ seconds: 0.5 })))?.map(([t]) => t)).toEqual(["kept", "struck", "silence", "kept"]);
  });
  it("its other end stays where it is on screen when the start is dragged", () => {
    expect(spacePreview(view(spaced), held({ at: { gap: "g" }, was: 0.5, seconds: 1, side: "start" }))?.scrollX).toBe(50);
  });
  it("nothing to draw once its place is gone", () => {
    expect(spacePreview(view(join), held({ at: { gap: "g" } }))).toBeNull();
    expect(spacePreview(view(join), held({ at: { before: "gone" } }))).toBeNull();
  });
});

describe("a right-click", () => {
  const on = (segs: ViewSegment[], px: number, o = {}) => spotAt(view(segs, o), px);
  it("in a clip means its place in the recording; near its edge, the join", () => {
    expect(on(join, 100)).toEqual({ on: "clip", tauId: "t10", near: 11, sped: false });
    expect(on(join, 195)).toMatchObject({ on: "join", at: { before: "t13" } });
    expect(on(join, 2)).toMatchObject({ on: "clip", tauId: "t10" });
  });
  it("on cut material means the join it lies in", () => {
    expect(on(join, 250, { collapse: false })).toMatchObject({ on: "join", at: { before: "t13" } });
  });
  it("on a space means it, and beside a narrow one too", () => {
    expect(on(spaced, 220)).toEqual({ on: "gap", tauId: "g", was: 0.5 });
    expect(on(spaced, 38, { pxps: 20 })).toMatchObject({ on: "gap" });
    expect(on(spaced, 195), "a wide one can be pointed at").toMatchObject({ on: "clip" });
  });
  it("means nothing on a struck clip or past the end", () => {
    expect(on([join[0], struck, join[2]], 250)).toBeNull();
    expect(on(join, 900)).toBeNull();
  });

  const inClip: SpotAt = { on: "clip", tauId: "t10", near: asRef(11), sped: false };
  it("offers a split and a space in a clip, a space at a join, and to take one out", () => {
    const labels = (s: SpotAt) => menuRows(s, null).map((r) => r.label);
    expect(labels(inClip)).toEqual(["Split here", "Add space here"]);
    expect(labels({ on: "join", at: { before: "t13" }, edge: { segIdx: 0, edge: "end" } })).toEqual(["Add space here"]);
    expect(labels({ on: "gap", tauId: "g", was: 0.5 })).toEqual(["Remove space"]);
  });
  it("says why a clip cannot be split there", () => {
    expect(menuRows(inClip, "no quiet place")).toMatchObject([{ off: true, title: "no quiet place" }, { off: true, title: "no quiet place" }]);
    expect(menuRows({ ...inClip, sped: true }, null).every((r) => r.off)).toBe(true);
  });
});

it("a press in the middle third takes the join; elsewhere on a shared cut it is a clip's edge", () => {
  expect(spaceGrip(view(join), 201, true)).toEqual({ at: { before: "t13" }, side: "end", was: 0 });
  expect(spaceGrip(view(join), 201, false)).toBeNull();
  expect(spaceGrip(view(join), 100, true)).toBeNull();
});
