// The person matte's noise check (src/tools/matte-check.ts): a person-shaped blob passes, the noise some GPUs make
// of Vision's segmentation (blocky black and white, or sparse speckle) does not, and a chunk of noise in a matte
// index is dropped so it is made again.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { MatteIndex } from "../src/compositor/matte";
import { checkChunks, chunkStretches } from "../src/tools/matte";
import {
  CHECK_H,
  CHECK_W,
  isNoise,
  MATTE_CHECK,
  matteRegions,
  regions,
  setVisionLearned,
  visionCompute,
} from "../src/tools/matte-check";

const W = CHECK_W;
const H = CHECK_H;

/** A deterministic random source, so a failure reproduces. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A head and shoulders: a soft-edged circle over a soft-edged rounded block, white on black. */
function person(w = W, h = H): Uint8Array {
  const px = new Uint8Array(w * h);
  const soft = (d: number) => Math.max(0, Math.min(255, Math.round(128 - d * 64)));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const head = Math.hypot(x - w * 0.5, y - h * 0.32) - h * 0.18;
      const body = Math.max(Math.abs(x - w * 0.5) - w * 0.22, h * 0.45 - y);
      px[y * w + x] = soft(Math.min(head, body));
    }
  return px;
}

/** Blocky noise, as the GPU's video mattes: runs a few px wide and a px or two tall, mostly white. */
function blocky(seed: number, w = W, h = H): Uint8Array {
  const r = rng(seed);
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; ) {
      const run = 2 + Math.floor(r() * 8);
      const v = r() < 0.7 ? 255 : 0;
      for (let k = 0; k < run && x + k < w; k++) {
        px[y * w + x + k] = v;
        if (y + 1 < h) px[(y + 1) * w + x + k] = v;
      }
      x += run;
    }
  return px;
}

/** Sparse speckle, as the GPU's still mattes once averaged down: mostly black, faint grey flecks. */
function speckle(seed: number, w = W, h = H): Uint8Array {
  const r = rng(seed);
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2)
      if (r() < 0.25) {
        const v = 40 + Math.floor(r() * 60);
        px[y * w + x] = v;
        px[y * w + x + 1] = v;
        if (y + 1 < h) px[(y + 1) * w + x] = v;
        if (y + 1 < h) px[(y + 1) * w + x + 1] = v;
      }
  return px;
}

describe("matte noise check", () => {
  it("counts a person on a background as two regions", () => {
    expect(regions(person(), W, H, 128)).toBe(2);
    expect(matteRegions(person(), W, H)).toBe(2);
    expect(isNoise(matteRegions(person(), W, H))).toBe(false);
  });

  it("passes an empty frame and a full one", () => {
    expect(matteRegions(new Uint8Array(W * H), W, H)).toBe(1);
    expect(isNoise(matteRegions(new Uint8Array(W * H).fill(255), W, H))).toBe(false);
  });

  it("passes a person with a few stray specks and two people", () => {
    const px = person();
    for (const [x, y] of [
      [10, 10],
      [300, 20],
      [40, 190],
    ])
      for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) px[(y + dy) * W + x + dx] = 255;
    expect(isNoise(matteRegions(px, W, H))).toBe(false);
    const two = new Uint8Array(W * H);
    const half = person(W / 2, H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W / 2; x++) two[y * W + x] = two[y * W + x + W / 2] = half[y * (W / 2) + x];
    expect(matteRegions(two, W, H)).toBeLessThan(10);
  });

  it("finds blocky noise and sparse speckle", () => {
    for (const seed of [1, 2, 3]) {
      expect(matteRegions(blocky(seed), W, H)).toBeGreaterThan(100);
      expect(isNoise(matteRegions(blocky(seed), W, H))).toBe(true);
      expect(isNoise(matteRegions(speckle(seed), W, H))).toBe(true);
    }
  });

  it("ignores regions under 4 px: one stray pixel is not noise", () => {
    const px = person();
    for (let i = 0; i < 200; i++) px[i * 37] = px[i * 37] ? 0 : 255;
    expect(regions(px, W, H, 128)).toBe(2);
  });
});

describe("chunkStretches", () => {
  it("splits a chunk's frame times at gaps and widens each stretch by a gap", () => {
    expect(chunkStretches([0, 33.3, 66.7, 1000, 1033.3])).toEqual([
      [-100, 166.7],
      [900, 1133.3],
    ]);
  });
});

describe("visionCompute", () => {
  it("is safe when asked for, and once the GPU has given noise", () => {
    setVisionLearned(false);
    expect(visionCompute({})).toBe("default");
    expect(visionCompute({ STUDIO_VISION_DEVICE: "safe" })).toBe("safe");
    expect(visionCompute({ STUDIO_VISION_DEVICE: "cpu" })).toBe("safe");
    setVisionLearned(true);
    expect(visionCompute({})).toBe("safe");
    setVisionLearned(undefined);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** A grey H.264 matte of `frames` frames, as the analyser writes it. */
function encode(file: string, frames: (i: number) => Uint8Array): void {
  const raw = Buffer.concat(Array.from({ length: 12 }, (_, i) => Buffer.from(frames(i))));
  const r = spawnSync(
    "ffmpeg",
    [
      ...["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-framerate", "30"],
      ...["-i", "-", "-vf", "format=yuv420p", "-c:v", "libx264", "-crf", "18", file],
    ],
    { input: raw },
  );
  if (r.status !== 0) throw new Error(r.stderr.toString());
}

describe.skipIf(!hasFfmpeg)("checkChunks", () => {
  it("keeps a good chunk (marked checked) and drops a chunk of noise, with its stretch", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "matte-check-"));
    encode(path.join(dir, "good.mp4"), () => person());
    encode(path.join(dir, "noise.mp4"), (i) => blocky(i + 10));
    const t = (from: number) => Array.from({ length: 12 }, (_, i) => from + i * 33.333);
    const index: MatteIndex = {
      version: 1,
      analyser: "apple-vision-person/balanced@1",
      name: "person",
      video: "v.mp4",
      hash: "h",
      size: [W, H],
      ranges: [
        [0, 400],
        [5000, 5400],
      ],
      chunks: [
        { file: "good.mp4", rate: 30, t: t(0) },
        { file: "noise.mp4", rate: 30, t: t(5000) },
      ],
    };
    const logged: string[] = [];
    expect(checkChunks(index, dir, (s) => logged.push(s))).toBe(true);
    expect(index.chunks.map((c) => [c.file, c.checked])).toEqual([["good.mp4", MATTE_CHECK]]);
    expect(index.ranges).toEqual([[0, 400]]);
    expect(existsSync(path.join(dir, "noise.mp4"))).toBe(false);
    expect(logged.join("\n")).toMatch(/noise\.mp4 is noise/);
    // checked once: nothing to do the second time
    expect(checkChunks(index, dir)).toBe(false);
  }, 30_000);
});
