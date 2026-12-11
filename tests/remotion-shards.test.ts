import { describe, expect, it } from "vitest";

import {
  MIN_SHARD_FRAMES,
  renderSettingsFromEnv,
  SHARD_CACHE_SHARE,
  SHARD_PORT_RETRY,
  shardPort0,
  shardCacheBytes,
  shardRanges,
} from "../src/render/remotion";

describe("shardRanges", () => {
  it("splits a range into contiguous inclusive pieces that cover it exactly", () => {
    const r = shardRanges(0, 3549, 4);
    expect(r).toEqual([
      [0, 887],
      [888, 1775],
      [1776, 2663],
      [2664, 3549],
    ]);
  });

  it("starts at the range's first frame", () => {
    expect(shardRanges(600, 2399, 2)).toEqual([
      [600, 1499],
      [1500, 2399],
    ]);
  });

  it("keeps each piece at least MIN_SHARD_FRAMES long", () => {
    expect(shardRanges(0, MIN_SHARD_FRAMES * 2 - 1, 8)).toHaveLength(2);
    expect(shardRanges(0, 99, 8)).toEqual([[0, 99]]);
  });

  it("never leaves a gap or overlap", () => {
    for (const [first, last, k] of [
      [0, 5309, 7],
      [17, 4000, 12],
      [0, 899, 3],
    ]) {
      const r = shardRanges(first, last, k);
      expect(r[0][0]).toBe(first);
      expect(r.at(-1)![1]).toBe(last);
      for (let i = 1; i < r.length; i++) expect(r[i][0]).toBe(r[i - 1][1] + 1);
    }
  });
});

describe("renderSettingsFromEnv", () => {
  it("defaults to one process and Remotion's own concurrency", () => {
    expect(renderSettingsFromEnv({})).toEqual({ shards: 1, concurrency: undefined });
  });
  it("reads positive integers and ignores anything else", () => {
    expect(renderSettingsFromEnv({ STUDIO_RENDER_SHARDS: "4", STUDIO_RENDER_CONCURRENCY: "8" })).toEqual({
      shards: 4,
      concurrency: 8,
    });
    expect(renderSettingsFromEnv({ STUDIO_RENDER_SHARDS: "0", STUDIO_RENDER_CONCURRENCY: "x" })).toEqual({
      shards: 1,
      concurrency: undefined,
    });
  });
});

describe("shardCacheBytes", () => {
  it("splits the shared budget across the processes", () => {
    const gb = 1024 ** 3;
    expect(shardCacheBytes(9, 185 * gb)).toBe(Math.floor((185 * gb * SHARD_CACHE_SHARE) / 9));
    expect(shardCacheBytes(9, 185 * gb) * 9).toBeLessThanOrEqual(185 * gb * SHARD_CACHE_SHARE);
  });
});

describe("shardPort0", () => {
  it("keeps every port of a render, retries included, under the range Linux gives outgoing connections", () => {
    for (let pid = 1; pid < 70000; pid += 7) {
      const p = shardPort0(pid);
      expect(p).toBeGreaterThanOrEqual(20000);
      expect(p + 2 * SHARD_PORT_RETRY).toBeLessThanOrEqual(32768);
    }
  });
  it("gives neighbouring pids blocks that do not overlap", () => {
    expect(shardPort0(101) - shardPort0(100)).toBe(2 * SHARD_PORT_RETRY);
  });
});
