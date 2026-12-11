/**
 * peaks-invalidate-span.test.ts — the waveform tile grid: its time↔index mapping, and the
 * span-scoped cache drop that rests on it.
 *
 * Every track-level edit used to clear BOTH tile caches wholesale (`invalidate` ignored its
 * level argument entirely), so a redact blanked the entire canvas and re-streamed it. Since
 * redact / restore / silence-range are length-preserving, tiles outside the edited span are
 * provably still correct — hence the span form.
 *
 * The risk this guards is asymmetric: keeping a tile that should have gone draws PRE-EDIT
 * audio as if it were current, which is far worse than a repaint. So these tests care most
 * about over-keeping — boundary-touching tiles, unparseable keys — not about how much is kept.
 *
 * A tile's width now VARIES BY BUCKET (constant bin budget, not constant seconds — see
 * peaks.ts). That makes the mapping itself worth testing, and it makes the invalidation
 * multi-bucket: the cache holds tiles from several buckets at once, an index means a different
 * span in each, and reading only the index would drop the wrong tiles at every zoom but the one
 * the code was written against. Nothing here hard-codes a tile width, for the same reason.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  peakCache, blendCache, spectroCache, invalidate, tileKey, type TileKind,
  TILE_BINS, tileSec, tileBins, tileIndexAt, tileSpan, binsPerSec, zoomBucket,
} from "../client/peaks.js";

const BUCKET = 6;
const W = tileSec(BUCKET); // this bucket's tile width, never assumed

const key = (i: number, prefix: TileKind = "p", track = "", bucket = BUCKET) =>
  tileKey(prefix, "ref-1", track, bucket, i, "mix");

function seed(indices: number[]): void {
  for (const k in peakCache) delete peakCache[k];
  for (const k in blendCache) delete blendCache[k];
  for (const k in spectroCache) delete spectroCache[k];
  for (const i of indices) {
    peakCache[key(i)] = [[i, i]];
    blendCache[key(i, "b")] = [[i, i, []]];
  }
}
const survivors = () => Object.keys(peakCache).map((k) => Number(/\|t(-?\d+)\|/.exec(k)![1])).sort((a, b) => a - b);

describe("peaks tile grid — time ↔ index", () => {
  it("every bucket asks the server for the same bin count", () => {
    for (let b = 0; b <= 10; b++) expect(tileBins(b)).toBe(TILE_BINS);
  });

  it("tile width is the bin budget divided by the bucket's bin density", () => {
    for (let b = 0; b <= 10; b++) expect(tileSec(b)).toBeCloseTo(TILE_BINS / binsPerSec(b), 9);
  });

  it("a coarser tile CONTAINS the finer tiles it overlaps — the fallback's whole premise", () => {
    // Both widths are powers of two, so the boundaries coincide exactly rather than nearly.
    // This is what lets the stale-while-revalidate path take one coarse tile and slice it,
    // instead of stitching 2**k finer ones.
    for (let fine = 1; fine <= 10; fine++) {
      for (let coarse = 0; coarse < fine; coarse++) {
        for (const t of [0, 3.5, 91.25, 3119.9]) {
          const [f0, f1] = tileSpan(tileIndexAt(t, fine), fine);
          const [c0, c1] = tileSpan(tileIndexAt(t, coarse), coarse);
          expect(c0, `coarse ${coarse} must start at/before fine ${fine} @${t}`).toBeLessThanOrEqual(f0);
          expect(c1, `coarse ${coarse} must end at/after fine ${fine} @${t}`).toBeGreaterThanOrEqual(f1);
        }
      }
    }
  });

  it("index and span are inverses, and spans tile the axis with no gap or overlap", () => {
    for (const b of [0, 4, 10]) {
      for (let i = 0; i < 40; i++) {
        const [a, z] = tileSpan(i, b);
        expect(tileIndexAt(a, b)).toBe(i);
        expect(tileIndexAt(z - 1e-9, b)).toBe(i);
        expect(tileSpan(i + 1, b)[0]).toBeCloseTo(z, 9); // butts against the next, no gap
      }
    }
  });

  it("the whole ep123 comp is a handful of tiles at the widest zoom, not thousands", () => {
    // The change this grid exists for: 3120s of comp across ~1400px. At a fixed 2.0s tile that
    // was 1560 requests — ~2.3s of single-threaded server time, ~1.9s of it pure per-request
    // overhead. Guard the ORDER of magnitude, not an exact count.
    const bucket = zoomBucket(1400 / 3120);
    const tiles = tileIndexAt(3120, bucket) - tileIndexAt(0, bucket) + 1;
    expect(tiles).toBeLessThan(20);
  });
});

describe("peaks invalidate — span form", () => {
  beforeEach(() => seed([0, 1, 2, 3, 4, 5]));

  it('"all" still drops everything', () => {
    invalidate("all");
    expect(Object.keys(peakCache)).toHaveLength(0);
    expect(Object.keys(blendCache)).toHaveLength(0);
  });

  it("drops only the tiles overlapping the span", () => {
    // A span strictly inside tile 2 touches only tile 2.
    invalidate({ s0: 2 * W + 0.4, s1: 2 * W + 0.6 });
    expect(survivors()).toEqual([0, 1, 3, 4, 5]);
  });

  it("drops EVERY tile a span straddles, not just the first", () => {
    invalidate({ s0: 1 * W + 0.5, s1: 4 * W + 0.5 }); // tiles 1,2,3,4
    expect(survivors()).toEqual([0, 5]);
  });

  it("clears the same tiles from the blend cache", () => {
    invalidate({ s0: 2 * W + 0.4, s1: 2 * W + 0.6 });
    const b = Object.keys(blendCache).map((k) => Number(/\|t(-?\d+)\|/.exec(k)![1])).sort((a, b2) => a - b2);
    expect(b).toEqual([0, 1, 3, 4, 5]);
  });

  it("keeps a tile that merely ABUTS the span (half-open [a, a+width))", () => {
    // The span is exactly tile 2 — tile 1 ends where it starts, tile 3 starts where it ends.
    invalidate({ s0: 2 * W, s1: 3 * W });
    expect(survivors()).toEqual([0, 1, 3, 4, 5]);
  });

  it("drops a tile the span only touches by a sliver", () => {
    invalidate({ s0: 2 * W - 0.001, s1: 2 * W + 0.001 }); // grazes tile 1's tail and tile 2's head
    expect(survivors()).toEqual([0, 3, 4, 5]);
  });

  it("reads the BUCKET out of the key, not just the index", () => {
    // The regression a variable tile width introduces. An edit at 0.5s lands in bucket-0 tile
    // 0 (which is 64x wider and starts at the origin) but nowhere near bucket-6 tile 2 — so
    // one must go and the other must stay. Read as bare indices they are 0 and 2, and no rule
    // over indices alone gets both right at every zoom.
    seed([]);
    peakCache[key(2, "p", "", 6)] = [[1, 1]];
    peakCache[key(0, "p", "", 0)] = [[1, 1]];
    expect(tileSpan(0, 0)[1], "bucket-0 tile 0 must cover 0.5s").toBeGreaterThan(0.5);
    expect(tileSpan(2, 6)[0], "bucket-6 tile 2 must not").toBeGreaterThan(0.5);
    invalidate({ s0: 0.4, s1: 0.6 });
    expect(Object.keys(peakCache)).toEqual([key(2, "p", "", 6)]);
  });

  it("drops tiles across every bucket the edit actually touches", () => {
    seed([]);
    for (let b = 0; b <= 10; b++) peakCache[key(tileIndexAt(100, b), "p", "", b)] = [[b, b]];
    invalidate({ s0: 100, s1: 100.1 });
    expect(Object.keys(peakCache)).toHaveLength(0);
  });

  it("clears spectrogram tiles too — they ride the same grid", () => {
    seed([]);
    spectroCache[key(2, "S", "0")] = new Uint8Array(4);
    spectroCache[key(9, "S", "0")] = new Uint8Array(4);
    invalidate({ s0: 2 * W + 0.1, s1: 2 * W + 0.2 });
    expect(Object.keys(spectroCache)).toEqual([key(9, "S", "0")]);
  });

  it("drops keys it cannot parse rather than keeping a maybe-stale tile", () => {
    peakCache["legacy-key-with-no-tile-index"] = [[0, 0]];
    invalidate({ s0: 0, s1: 0.1 });
    expect(peakCache["legacy-key-with-no-tile-index"]).toBeUndefined();
  });

  it("falls back to a full clear when the span is not finite", () => {
    invalidate({ s0: NaN, s1: 5 });
    expect(Object.keys(peakCache)).toHaveLength(0);
  });

  it("does not care which cache namespace or track a tile belongs to", () => {
    seed([]);
    peakCache[key(2, "p", "")] = [[1, 1]];
    peakCache[key(2, "s", "0")] = [[1, 1]];
    peakCache[key(2, "s", "1")] = [[1, 1]];
    peakCache[key(9, "s", "1")] = [[1, 1]];
    invalidate({ s0: 2 * W + 0.1, s1: 2 * W + 0.2 });
    expect(Object.keys(peakCache)).toEqual([key(9, "s", "1")]);
  });
});
