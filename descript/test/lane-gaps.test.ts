import { describe, it, expect } from "vitest";
import { laneGaps, dragIntoGap, LANE_GAP_MIN_S } from "../lib/fst/lane-gaps";

describe("laneGaps", () => {
  it("finds none on a lane with fewer than two spans", () => {
    expect(laneGaps([], undefined)).toEqual([]);
    expect(laneGaps([[0, 5]], [])).toEqual([]);
  });

  it("gives a redact as restorable, from the end of one span to the start of the next", () => {
    expect(laneGaps([[0, 5], [7, 9]], ["redact"])).toEqual([{ start: 5, end: 7, kind: "redact", restorable: true }]);
  });

  it("locks a spacer and an irregular gap", () => {
    expect(laneGaps([[0, 5], [7, 9], [10, 12]], ["insert", "unknown"])).toEqual([
      { start: 5, end: 7, kind: "insert", restorable: false },
      { start: 9, end: 10, kind: "unknown", restorable: false },
    ]);
  });

  it("pairs each gap with the kind at its own index", () => {
    const gaps = laneGaps([[0, 1], [2, 3], [4, 5], [6, 7]], ["insert", "redact", "insert"]);
    expect(gaps.map((g) => g.restorable)).toEqual([false, true, false]);
  });

  it("calls a gap with no kind unknown, and locks it", () => {
    const locked = { start: 5, end: 7, kind: "unknown", restorable: false };
    expect(laneGaps([[0, 5], [7, 9]], undefined)).toEqual([locked]);
    expect(laneGaps([[0, 5], [7, 9]], [])).toEqual([locked]);
  });

  it("keeps touching and narrow gaps, so an index still means the space after that span", () => {
    const gaps = laneGaps([[0, 5], [5, 6], [6 + LANE_GAP_MIN_S / 2, 8], [9, 10]], ["redact", "redact", "insert"]);
    expect(gaps).toHaveLength(3);
    expect(gaps.map((g) => g.end - g.start < LANE_GAP_MIN_S)).toEqual([true, true, false]);
    expect(gaps[2].kind).toBe("insert");
  });
});

describe("dragIntoGap", () => {
  it("is a drag to the right when the gap is on the right", () => {
    expect(dragIntoGap({ cut: 5, pos: 5.5, gapDir: 1 })).toBe(true);
    expect(dragIntoGap({ cut: 5, pos: 4.5, gapDir: 1 })).toBe(false);
  });

  it("is a drag to the left when the gap is on the left", () => {
    expect(dragIntoGap({ cut: 5, pos: 4.5, gapDir: -1 })).toBe(true);
    expect(dragIntoGap({ cut: 5, pos: 5.5, gapDir: -1 })).toBe(false);
  });

  it("is never true with no gap beside the cut, or before the line has moved", () => {
    expect(dragIntoGap({ cut: 5, pos: 5.5, gapDir: 0 })).toBe(false);
    expect(dragIntoGap({ cut: 5, pos: 4.5, gapDir: 0 })).toBe(false);
    expect(dragIntoGap({ cut: 5, pos: 5, gapDir: 1 })).toBe(false);
    expect(dragIntoGap({ cut: 5, pos: 5, gapDir: -1 })).toBe(false);
  });
});
