/**
 * peaks-tile-kinds.test.ts — a tile's kind picks its cache and its data shape.
 *
 * fold.ts once read spectrogram tiles from the peak cache, always missed, and only drew
 * through the coarser-bucket fallback. getTile/putTile take the kind instead of a cache.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { peakCache, blendCache, spectroCache, invalidate, tileKey, getTile, putTile, nearestTile } from "../client/peaks.js";
import type { PeakBin } from "../lib/audio/buffer-math.js";

beforeEach(() => invalidate("all"));

describe("tile kinds", () => {
  it("each kind is stored in its own shape's cache", () => {
    putTile("p", tileKey("p", "r", "", 3, 0, "p"), [[0, 1]]);
    putTile("sr", tileKey("sr", "r", "0", 3, 0, "p"), [[0, 1]]);
    putTile("b", tileKey("b", "r", "", 3, 0, "p"), [[0, 1, [1]]]);
    putTile("S", tileKey("S", "r", "0", 3, 0, 64), new Uint8Array(64));
    expect(Object.keys(peakCache).sort()).toEqual(["p|r||z3|t0|p", "sr|r|0|z3|t0|p"]);
    expect(Object.keys(blendCache)).toEqual(["b|r||z3|t0|p"]);
    expect(Object.keys(spectroCache)).toEqual(["S|r|0|z3|t0|64"]);
  });

  it("a spectrogram's band count is written into its key as the decimal string", () => {
    expect(tileKey("S", "r", "1", 5, 2, 128)).toBe(tileKey("S", "r", "1", 5, 2, "128"));
  });

  it("getTile and nearestTile read the kind's cache", () => {
    const cells = new Uint8Array(8);
    putTile("S", tileKey("S", "r", "0", 2, 0, 4), cells);
    const exact: Uint8Array | undefined = getTile("S", tileKey("S", "r", "0", 2, 0, 4));
    expect(exact).toBe(cells);
    expect(getTile("s", tileKey("S", "r", "0", 2, 0, 4))).toBeUndefined();
    // a finer bucket falls back to the coarser cached tile of the same kind and band count
    const near = nearestTile("S", "r", "0", 4, 3, 4);
    expect(near?.bins).toBe(cells);
    expect(near?.bucket).toBe(2);
    expect(nearestTile("S", "r", "0", 8, 3, 4)).toBeNull();
    const bins: PeakBin[] = [[0, 1]];
    putTile("s", tileKey("s", "r", "0", 2, 0, "r"), bins);
    expect(nearestTile("s", "r", "0", "r", 0, 2)?.bins).toBe(bins);
  });
});
