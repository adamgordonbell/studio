/** client-marquee-drag.test.ts — what a marquee selects, and what its bar says and where. */
import { describe, expect, it } from "vitest";
import type { FoldFrame } from "../client/fold-frame.js";
import { farEnd, marqueeSpan, selectionBar } from "../client/marquee-drag.js";
import type { SourceFrame } from "../client/source-frame.js";
import { asComp, asSeq } from "../lib/clock-types.js";
import { layoutSegments } from "../lib/fst/layout.js";
import { keptSeg } from "./view-segments.js";

describe("the span", () => {
  it("runs from the end that stays to the pointer, whichever is first", () => {
    expect([marqueeSpan([], 5, 7), marqueeSpan([], 5, 3)]).toEqual([[5, 7], [3, 5]]);
  });
  it("stops at a sped clip on either side", () => {
    const sped: [number, number][] = [[1, 2], [6, 8]];
    expect([marqueeSpan(sped, 5, 9), marqueeSpan(sped, 5, 0)]).toEqual([[5, 6], [2, 5]]);
  });
  it("is empty from a place inside a sped clip", () => {
    expect(marqueeSpan([[4, 8]], 5, 20)).toEqual([5, 5]);
  });
});

describe("a ⇧ click", () => {
  it("reaches from the playhead when nothing is selected", () => {
    expect(farEnd(null, 4, 9)).toBe(4);
  });
  it("moves the nearer end of what is selected, from inside it or outside", () => {
    expect([farEnd([2, 8], 0, 9), farEnd([2, 8], 0, 7), farEnd([2, 8], 0, 3), farEnd([2, 8], 0, 1)]).toEqual([2, 2, 8, 8]);
  });
});

describe("the bar", () => {
  const segs = [keptSeg(0, 10, 0)];
  const view = { segs, layout: layoutSegments(segs, { pxps: 100, collapse: false }).layout, pxps: 100, scrollX: 50 };
  const fold = { view } as unknown as FoldFrame;
  // two 100 px lanes under a 40 px ruler, showing [10, 20] across 1000 CSS px
  const lanes = (silences: object[]) => ({ kind: "lanes", w: 2000, win: { w0: 10, w1: 20 }, lanes: { cssH: 240, rulerCss: 40, NT: 2 }, selection: { silences } }) as unknown as SourceFrame;
  const laneSel = { lane: 1, name: "don", ref: "seq", trackRef: null, s0: asSeq(12), s1: asSeq(14) };

  it("sits over the middle of a composition range and says how much goes", () => {
    expect(selectionBar({ foldSel: { t0: asComp(2), t1: asComp(4) }, laneSel: null }, fold, null)).toEqual({ over: "fold", x: 250, y: 6, label: "✂ delete 2.00s", title: "" });
  });
  it("on a lane, says what the silence will cut, and lists it on hover", () => {
    const bar = selectionBar({ foldSel: null, laneSel }, fold, lanes([{ s0: 12, s1: 13 }, { s0: 13.5, s1: 14 }]));
    expect(bar).toMatchObject({ over: "src", x: 300, y: 144, label: "silence don 1.50s" });
    expect(bar!.title).toMatch(/^silences 0:12\.00–0:13\.00, 0:13\.50–0:14\.00: /);
  });
  it("with no preview, says the stretch marked", () => {
    expect(selectionBar({ foldSel: null, laneSel }, fold, lanes([]))).toMatchObject({ label: "silence don 2.00s", title: "" });
  });
  it("has nowhere to go when its lane is not on screen", () => {
    expect(selectionBar({ foldSel: null, laneSel }, fold, { kind: "notice" } as SourceFrame)).toBeNull();
  });
});
