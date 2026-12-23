/** client-marker-lane.test.ts — findings to flags on the fold lane's marker strip, and clicks on them. */
import { asComp } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { flagAt, markerFlags, type Marker } from "../client/marker-lane.js";

const at = (t: number, nav: number, o: Partial<Marker> = {}): Marker => ({ t: asComp(t), nav, err: false, label: "gap", ...o });
const x = (t: number) => t;

describe("flags", () => {
  it("one per column, left to right, each selecting its first finding", () => {
    expect(markerFlags([at(100, 0), at(20, 1), at(101, 2)], x, 500)).toEqual([
      { x: 20, n: 1, err: false, nav: 1, label: "gap" },
      { x: 100, n: 2, err: false, nav: 0, label: "gap" },
    ]);
  });
  it("a shared flag is an error if any is, and names a label only if they agree", () => {
    expect(markerFlags([at(100, 0), at(100, 1, { err: true, label: "sliver" })], x, 500)).toMatchObject([{ err: true, label: "mixed" }]);
  });
  it("leaves out what has no place or is off the canvas", () => {
    expect(markerFlags([at(-8, 0), at(508, 1), at(3, 2)], (t) => (t === 3 ? null : t), 500)).toEqual([]);
  });
});

describe("a click", () => {
  const flags = markerFlags([at(100, 0), at(110, 1)], x, 500);
  it("takes the nearest flag within 8 px", () => {
    expect([flagAt(flags, 104)?.nav, flagAt(flags, 118)?.nav, flagAt(flags, 119), flagAt([], 1)]).toEqual([0, 1, null, null]);
  });
});
