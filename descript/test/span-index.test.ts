/**
 * span-index.test.ts — the index ranges hold every span the full scan would find, and a list
 * the index can't vouch for falls back to the whole range.
 */
import { describe, it, expect } from "vitest";
import { candidates, spanLookup, valueRange, startsBefore, maxEndTo } from "../lib/span-index.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

type S = { t: number; e: number };
const T = (x: S) => x.t;
const E = (x: S) => x.e;

function spans(rng: () => number, n: number): S[] {
  // sorted by start; ends unsorted (some long spans outlast later ones), some zero-length
  let t = 0;
  return Array.from({ length: n }, () => {
    t += rng() < 0.2 ? 0 : rng();
    return { t, e: t + (rng() < 0.1 ? rng() * 5 : rng() < 0.1 ? 0 : rng() * 0.5) };
  });
}

describe("span index", () => {
  it("candidates holds every span with end > lo and start < hi", () => {
    const rng = mulberry32(3);
    for (let trial = 0; trial < 300; trial++) {
      const xs = spans(rng, Math.floor(rng() * 80));
      const lo = rng() * 40 - 2;
      const hi = lo + (rng() < 0.2 ? 0 : rng() * 5);
      const [a, b] = candidates(xs, "t-e", T, E, lo, hi);
      xs.forEach((x, i) => {
        if (x.e > lo && x.t < hi) expect(i >= a && i < b, `span ${i} of trial ${trial}`).toBe(true);
      });
    }
  });
  it("valueRange holds every value in [lo, hi]; startsBefore counts starts under hi", () => {
    const rng = mulberry32(4);
    for (let trial = 0; trial < 300; trial++) {
      const xs = spans(rng, Math.floor(rng() * 80));
      const lo = rng() * 40;
      const hi = lo + rng() * 3;
      const [a, b] = valueRange(xs, "t", T, lo, hi);
      xs.forEach((x, i) => expect(x.t >= lo && x.t <= hi).toBe(i >= a && i < b));
      expect(startsBefore(xs, "t-e", T, E, hi)).toBe(xs.filter((x) => x.t < hi).length);
    }
  });
  it("spanLookup gives the ranges candidates does, and sees a list changed since the last one was made", () => {
    const xs = spans(mulberry32(5), 60);
    const was = spanLookup(xs, T, E);
    for (let lo = -1; lo < 40; lo += 0.7) expect(was(lo, lo + 2)).toEqual(candidates(xs, "t-e", T, E, lo, lo + 2));
    xs[0].e = 1000; // now every span from the first on can overlap
    expect(spanLookup(xs, T, E)(500, 600)[0]).toBe(0);
  });
  it("an unsorted list, or one with a NaN, gets the whole range", () => {
    const xs: S[] = [{ t: 2, e: 3 }, { t: 1, e: 1.5 }];
    expect(candidates(xs, "t-e", T, E, 5, 6)).toEqual([0, 2]);
    expect(valueRange(xs, "t", T, 5, 6)).toEqual([0, 2]);
    expect(maxEndTo(xs, "t-e", T, E)).toBeNull();
    const nan: S[] = [{ t: 0, e: NaN }, { t: 1, e: 2 }];
    expect(candidates(nan, "t-e", T, E, 5, 6)).toEqual([0, 2]);
  });
  it("needProper widens to the whole range when some span ends before it starts", () => {
    const xs: S[] = [{ t: 0, e: 1 }, { t: 5, e: 4 }, { t: 9, e: 10 }];
    expect(candidates(xs, "t-e", T, E, 20, 30, true)).toEqual([0, 3]);
    expect(candidates(xs, "t-e", T, E, 20, 30)).toEqual([3, 3]);
  });
});
