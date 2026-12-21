/**
 * order-stat.test.ts — selection gives the value a sort gives, and the thresholds built on it
 * match the sort-based ones they replaced.
 */
import { describe, it, expect } from "vitest";
import { kthSmallest, positives } from "../lib/audio/order-stat.js";
import { computeLocalThreshold } from "../lib/audio/audio-energy.js";
import { trackSnapThreshold } from "../lib/audio/resolve-energy.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

/** A plausible RMS envelope: silences (zeros), noise floor, speech bursts, repeated values. */
function envelope(rng: () => number, n: number): Float64Array {
  const a = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = rng();
    a[i] = r < 0.15 ? 0 : r < 0.3 ? 0.001 : r < 0.6 ? Math.round(rng() * 100) / 1e4 : rng() * 0.3;
  }
  return a;
}

// the sort-based versions, as they were
function localThresholdBySort(samples: Float64Array, hz: number, fraction = 0.2, windowSec = 8): Float64Array {
  const n = samples.length;
  const out = new Float64Array(n);
  const nz: number[] = [];
  for (let i = 0; i < n; i++) if (samples[i] > 0) nz.push(samples[i]);
  if (nz.length < 100) return out.fill(0.01);
  nz.sort((a, b) => a - b);
  const gp5 = nz[Math.floor(nz.length * 0.05)];
  const gp90 = nz[Math.floor(nz.length * 0.9)];
  const absFloor = Math.max(gp5 * 3, gp90 * 0.05);
  const absCeil = gp90 * 0.35;
  const half = Math.max(1, Math.round(windowSec * hz));
  const grid = Math.max(1, Math.round(0.5 * hz));
  const pts: { at: number; thr: number }[] = [];
  for (let g = 0; g < n; g += grid) {
    const win: number[] = [];
    for (let i = Math.max(0, g - half); i < Math.min(n, g + half); i += 4) if (samples[i] > 0) win.push(samples[i]);
    let thr: number;
    if (win.length < 20) thr = absFloor;
    else {
      win.sort((a, b) => a - b);
      thr = win[Math.floor(win.length * 0.9)] * fraction;
    }
    pts.push({ at: g, thr: Math.min(absCeil, Math.max(absFloor, thr)) });
  }
  for (let k = 0; k < pts.length; k++) {
    const a = pts[k];
    const b = pts[k + 1] ?? a;
    const span = Math.max(1, b.at - a.at);
    for (let i = a.at; i < Math.min(n, b.at); i++) out[i] = a.thr + ((b.thr - a.thr) * (i - a.at)) / span;
  }
  const last = pts[pts.length - 1];
  for (let i = last.at; i < n; i++) out[i] = last.thr;
  return out;
}
function snapBySort(rms: Float64Array): number {
  const nz: number[] = [];
  for (let i = 0; i < rms.length; i++) if (rms[i] > 0) nz.push(rms[i]);
  if (nz.length < 100) return 0.01;
  nz.sort((a, b) => a - b);
  const pct = (p: number) => nz[Math.min(nz.length - 1, Math.floor(nz.length * p))];
  return Math.max(pct(0.1) * 3, pct(0.9) * 0.05);
}

describe("kthSmallest", () => {
  it("is the k-th value of the sorted array, for every k, with duplicates and ties", () => {
    const rng = mulberry32(11);
    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + Math.floor(rng() * 60);
      const vals = Array.from({ length: n }, () => (rng() < 0.4 ? Math.floor(rng() * 4) : rng()));
      const sorted = [...vals].sort((a, b) => a - b);
      for (let k = 0; k < n; k++) expect(kthSmallest(Float64Array.from(vals), n, k)).toBe(sorted[k]);
    }
  });
  it("reads only the first n entries", () => {
    const a = Float64Array.from([5, 1, 4, 0, 0, 0]);
    expect(kthSmallest(a, 3, 0)).toBe(1);
    expect(kthSmallest(a, 3, 2)).toBe(5);
  });
  it("refuses a k outside the range", () => {
    expect(() => kthSmallest(new Float64Array(3), 3, 3)).toThrow(RangeError);
  });
  it("positives keeps the values above zero, in order", () => {
    const { a, n } = positives(Float64Array.from([0, 2, -1, NaN, 3]));
    expect([...a.subarray(0, n)]).toEqual([2, 3]);
  });
});

describe("thresholds by selection", () => {
  it("computeLocalThreshold matches the sort-based threshold sample for sample", () => {
    const rng = mulberry32(5);
    for (const n of [50, 500, 20_000]) {
      const env = envelope(rng, n);
      expect([...computeLocalThreshold(env, 100, 0.3)]).toEqual([...localThresholdBySort(env, 100, 0.3)]);
    }
  });
  it("trackSnapThreshold matches the sort-based threshold", () => {
    const rng = mulberry32(9);
    for (const n of [50, 5_000, 100_000]) {
      const env = envelope(rng, n);
      expect(trackSnapThreshold(env)).toBe(snapBySort(env));
    }
  });
});
