import { describe, it, expect } from "vitest";
import { mergeIntervals, collectChannelIntervals } from "../src/planner/groups";
import { getFaceBoundsAtTime } from "../src/planner/video";
import type { OverlayEntry } from "../src/types/composition";
import type { FaceBoundsSample } from "../src/types/timeline";

// ---------------------------------------------------------------------------
// mergeIntervals
// ---------------------------------------------------------------------------

describe("mergeIntervals", () => {
  it("returns empty for empty input", () => {
    expect(mergeIntervals([])).toEqual([]);
  });

  it("returns single interval unchanged", () => {
    expect(mergeIntervals([{ startMs: 100, endMs: 200 }])).toEqual([{ startMs: 100, endMs: 200 }]);
  });

  it("merges overlapping intervals", () => {
    const result = mergeIntervals([
      { startMs: 0, endMs: 10 },
      { startMs: 5, endMs: 15 },
    ]);
    expect(result).toEqual([{ startMs: 0, endMs: 15 }]);
  });

  it("merges adjacent intervals (touching boundaries)", () => {
    const result = mergeIntervals([
      { startMs: 0, endMs: 10 },
      { startMs: 10, endMs: 20 },
    ]);
    expect(result).toEqual([{ startMs: 0, endMs: 20 }]);
  });

  it("keeps disjoint intervals separate", () => {
    const result = mergeIntervals([
      { startMs: 0, endMs: 10 },
      { startMs: 20, endMs: 30 },
    ]);
    expect(result).toEqual([
      { startMs: 0, endMs: 10 },
      { startMs: 20, endMs: 30 },
    ]);
  });

  it("handles unsorted input", () => {
    const result = mergeIntervals([
      { startMs: 20, endMs: 30 },
      { startMs: 0, endMs: 10 },
      { startMs: 5, endMs: 25 },
    ]);
    expect(result).toEqual([{ startMs: 0, endMs: 30 }]);
  });

  it("merges chain of overlapping intervals into one", () => {
    const result = mergeIntervals([
      { startMs: 0, endMs: 5 },
      { startMs: 3, endMs: 8 },
      { startMs: 7, endMs: 12 },
      { startMs: 11, endMs: 15 },
    ]);
    expect(result).toEqual([{ startMs: 0, endMs: 15 }]);
  });

  it("handles interval fully contained within another", () => {
    const result = mergeIntervals([
      { startMs: 0, endMs: 100 },
      { startMs: 20, endMs: 50 },
    ]);
    expect(result).toEqual([{ startMs: 0, endMs: 100 }]);
  });
});

// ---------------------------------------------------------------------------
// collectChannelIntervals
// ---------------------------------------------------------------------------

describe("collectChannelIntervals", () => {
  it("returns empty when no entries occupy the channel", () => {
    const result = collectChannelIntervals("text", []);
    expect(result).toEqual([]);
  });

  it("collects intervals from entries that occupy the channel", () => {
    // "title" occupies ["text"] per verb registry
    const entries: OverlayEntry[] = [{ startMs: 1000, endMs: 4000, component: "title", props: {} }];
    const result = collectChannelIntervals("text", entries);
    expect(result).toEqual([{ startMs: 1000, endMs: 4000 }]);
  });

  it("collects intervals from list entries using component-to-verb mapping", () => {
    // "list-panel" maps to "LIST" which occupies ["text", "layout"]
    const entries: OverlayEntry[] = [{ startMs: 0, endMs: 5000, component: "list-panel", props: {} }];
    const result = collectChannelIntervals("layout", entries);
    expect(result).toEqual([{ startMs: 0, endMs: 5000 }]);
  });

  it("collects intervals from sequence entries", () => {
    // "sequence" occupies ["text", "layout"]
    const entries: OverlayEntry[] = [{ startMs: 2000, endMs: 6000, component: "sequence", props: {} }];
    const result = collectChannelIntervals("text", entries);
    expect(result).toEqual([{ startMs: 2000, endMs: 6000 }]);
  });

  it("ignores entries whose verb does not occupy the channel", () => {
    // "title" occupies ["text"] but not "layout"
    const entries: OverlayEntry[] = [{ startMs: 0, endMs: 1000, component: "title", props: {} }];
    const result = collectChannelIntervals("layout", entries);
    expect(result).toEqual([]);
  });

  it("collects from mixed entry types in one list", () => {
    const entries: OverlayEntry[] = [
      { startMs: 0, endMs: 1000, component: "title", props: {} },
      { startMs: 2000, endMs: 5000, component: "list-panel", props: {} },
      { startMs: 6000, endMs: 9000, component: "sequence", props: {} },
    ];
    const result = collectChannelIntervals("text", entries);
    expect(result).toHaveLength(3);
    expect(result).toEqual([
      { startMs: 0, endMs: 1000 },
      { startMs: 2000, endMs: 5000 },
      { startMs: 6000, endMs: 9000 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// getFaceBoundsAtTime
// ---------------------------------------------------------------------------

describe("getFaceBoundsAtTime", () => {
  it("returns undefined for empty samples", () => {
    expect(getFaceBoundsAtTime([], 5000)).toBeUndefined();
  });

  it("returns undefined when closest sample has no faces", () => {
    const samples: FaceBoundsSample[] = [{ timeMs: 1000, faces: [] }];
    expect(getFaceBoundsAtTime(samples, 1000)).toBeUndefined();
  });

  it("returns the first face from the closest sample", () => {
    const samples: FaceBoundsSample[] = [
      { timeMs: 1000, faces: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }] },
      { timeMs: 3000, faces: [{ x: 0.5, y: 0.6, width: 0.7, height: 0.8 }] },
    ];
    const result = getFaceBoundsAtTime(samples, 2800);
    expect(result).toEqual({ x: 0.5, y: 0.6, width: 0.7, height: 0.8 });
  });

  it("picks the closest sample by time distance", () => {
    const samples: FaceBoundsSample[] = [
      { timeMs: 0, faces: [{ x: 0, y: 0, width: 0.1, height: 0.1 }] },
      { timeMs: 5000, faces: [{ x: 0.5, y: 0.5, width: 0.2, height: 0.2 }] },
      { timeMs: 10000, faces: [{ x: 1, y: 1, width: 0.3, height: 0.3 }] },
    ];
    // Equidistant between 0 and 5000 — first wins (strict < check)
    const result = getFaceBoundsAtTime(samples, 2500);
    expect(result).toEqual({ x: 0, y: 0, width: 0.1, height: 0.1 });

    // Closer to 5000
    const result2 = getFaceBoundsAtTime(samples, 4000);
    expect(result2).toEqual({ x: 0.5, y: 0.5, width: 0.2, height: 0.2 });
  });

  it("uses first face when multiple faces exist", () => {
    const samples: FaceBoundsSample[] = [
      {
        timeMs: 1000,
        faces: [
          { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
          { x: 0.9, y: 0.9, width: 0.1, height: 0.1 },
        ],
      },
    ];
    const result = getFaceBoundsAtTime(samples, 1000);
    expect(result).toEqual({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 });
  });
});
