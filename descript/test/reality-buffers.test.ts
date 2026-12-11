/**
 * reality-buffers.test.ts — page math for client reality playback. Pure splitter
 * coverage; the PCM proof that a page-split render equals the server mixer lives
 * in Gate 2 (fst-reality-audio.spec.ts, "paged" window).
 */

import { describe, it, expect } from "vitest";
import { pageWindowSlices, pagedBufferKey, pageSiteId, PAGE_SEC } from "../client/reality-buffers.js";
import type { TrackWindowSlices } from "../client/preview-schedule.js";

const tw = (trackIdx: number, slices: TrackWindowSlices["slices"]): TrackWindowSlices => ({
  trackIdx,
  bufferKey: `R:${trackIdx}`,
  slices,
});

describe("pageWindowSlices", () => {
  it("a slice inside one page passes through, rebased to the page", () => {
    const { windowSlices, pages } = pageWindowSlices("R", [
      tw(0, [{ srcOffset: 65, destTime: 0, dur: 10, speed: 1, xfadeIn: 0, xfadeOut: 0.005 }]),
    ]);
    expect(pages).toEqual([2]);
    expect(windowSlices).toHaveLength(1);
    expect(windowSlices[0].bufferKey).toBe(pagedBufferKey("R", 0, 2));
    const sl = windowSlices[0].slices[0];
    expect(sl.srcOffset).toBeCloseTo(65 - 2 * PAGE_SEC, 9);
    expect(sl.dur).toBeCloseTo(10, 9);
    expect(sl.xfadeOut).toBeCloseTo(0.005, 12);
  });

  it("a slice crossing a page boundary splits seamlessly: durs sum, dest contiguous, interior fades zero", () => {
    const { windowSlices, pages } = pageWindowSlices("R", [
      tw(0, [{ srcOffset: 55, destTime: 3, dur: 10, speed: 1, xfadeIn: 0.005, xfadeOut: 0.005 }]),
    ]);
    expect(pages).toEqual([1, 2]);
    const g1 = windowSlices.find((g) => g.bufferKey === pagedBufferKey("R", 0, 1))!;
    const g2 = windowSlices.find((g) => g.bufferKey === pagedBufferKey("R", 0, 2))!;
    const a = g1.slices[0];
    const b = g2.slices[0];
    expect(a.srcOffset).toBeCloseTo(25, 9); // 55 − 30
    expect(a.dur).toBeCloseTo(5, 9); // up to the 60s boundary
    expect(b.srcOffset).toBeCloseTo(0, 9);
    expect(b.dur).toBeCloseTo(5, 9);
    expect(a.destTime + a.dur).toBeCloseTo(b.destTime, 12); // no dest gap at the split
    // exterior fades survive on their edge part; the split point itself is seamless
    expect(a.xfadeIn).toBeCloseTo(0.005, 12);
    expect(a.xfadeOut).toBe(0);
    expect(b.xfadeIn).toBe(0);
    expect(b.xfadeOut).toBeCloseTo(0.005, 12);
  });

  it("multiple tracks and slices group per (track, page) preserving order", () => {
    const { windowSlices } = pageWindowSlices("R", [
      tw(0, [
        { srcOffset: 10, destTime: 0, dur: 5, speed: 1, xfadeIn: 0, xfadeOut: 0.005 },
        { srcOffset: 20, destTime: 4.995, dur: 5, speed: 1, xfadeIn: 0.005, xfadeOut: 0 },
      ]),
      tw(1, [{ srcOffset: 10, destTime: 0, dur: 5, speed: 1, xfadeIn: 0, xfadeOut: 0 }]),
    ]);
    const g0 = windowSlices.find((g) => g.bufferKey === pagedBufferKey("R", 0, 0))!;
    expect(g0.slices).toHaveLength(2);
    expect(g0.slices[0].srcOffset).toBeCloseTo(10, 9);
    expect(g0.slices[1].srcOffset).toBeCloseTo(20, 9);
    expect(windowSlices.find((g) => g.bufferKey === pagedBufferKey("R", 1, 0))!.slices).toHaveLength(1);
  });
});

describe("pageSiteId — immutable raw pages", () => {
  it("the site id is the page alone: raw file audio never revs", () => {
    expect(pageSiteId(3)).toBe("page:3");
    expect(pageSiteId(0)).toBe("page:0");
  });
});
