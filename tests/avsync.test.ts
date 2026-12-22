import { afterEach, describe, it, expect, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  crossCorrelate,
  decodeFrames,
  fft,
  inferSourceStart,
  measureAudio,
  measureVideo,
  FRAME_MATCH_MSE,
  parseAvsyncArgs,
  pickPoints,
  verdict,
  SAMPLE_RATE,
  AvsyncError,
} from "../src/tools/avsync";
import type { PointResult } from "../src/tools/avsync";

/** Deterministic noise; different seeds give unrelated streams (a hash per sample, not one LCG cycle) */
function noise(n: number, seed = 1): Float64Array {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453;
    out[i] = x - Math.floor(x) - 0.5;
  }
  return out;
}

describe("avsync: cross-correlation", () => {
  it("fft of an impulse is flat, and inverse undoes forward", () => {
    const re = new Float64Array(8);
    const im = new Float64Array(8);
    re[0] = 1;
    fft(re, im);
    expect([...re].every((v) => Math.abs(v - 1) < 1e-12)).toBe(true);
    const sig = noise(16);
    const r = Float64Array.from(sig);
    const i = new Float64Array(16);
    fft(r, i);
    fft(r, i, true);
    for (let k = 0; k < 16; k++) expect(r[k] / 16).toBeCloseTo(sig[k], 10);
  });

  it("finds where a window sits inside a longer signal, at sample precision", () => {
    const b = noise(20000);
    const a = b.subarray(4321, 4321 + 8000);
    const { lag, corr } = crossCorrelate(a, b);
    expect(lag).toBe(4321);
    expect(corr).toBeCloseTo(1, 6);
  });

  it("still finds the lag under added noise, with a lower correlation", () => {
    const b = noise(20000);
    const extra = noise(8000, 7);
    const a = new Float64Array(8000);
    for (let i = 0; i < 8000; i++) a[i] = b[1000 + i] + 0.5 * extra[i];
    const { lag, corr } = crossCorrelate(a, b);
    expect(lag).toBe(1000);
    expect(corr).toBeGreaterThan(0.8);
    expect(corr).toBeLessThan(1);
  });

  it("reports a weak correlation for unrelated signals", () => {
    const { corr } = crossCorrelate(noise(4000, 3), noise(9000, 5));
    expect(corr).toBeLessThan(0.2);
  });
});

describe("avsync: points and verdict", () => {
  it("spreads points over the render, leaving room for each window", () => {
    expect(pickPoints(499, 10, 2)).toHaveLength(10);
    expect(pickPoints(499, 10, 2).every((t) => t >= 0 && t + 2 <= 499)).toBe(true);
    // a 2 s clip with a 1.4 s window: one point
    expect(pickPoints(2.03, 10, 1.4)).toEqual([0.29]);
    expect(pickPoints(1, 10, 2)).toEqual([]);
  });

  it("is in sync only when every measured point is within ±2 ms; skipped points don't count", () => {
    const p = (audioMs?: number): PointResult => ({ timeSec: 0, rms: 1000, audioMs, videoMatched: 0, videoFrames: 0 });
    expect(verdict([p(0.1), p(-1.9), p(undefined)])).toMatchObject({ status: "in sync", measured: 2, outside: 0 });
    expect(verdict([p(0.1), p(42.7), p(42.6)])).toMatchObject({
      status: "out of sync",
      measured: 3,
      outside: 2,
      medianMs: 42.6,
    });
    expect(verdict([p(undefined)])).toMatchObject({ status: "unmeasured" });
  });

  it("parses the command line and infers a clip's start frame", () => {
    expect(parseAvsyncArgs(["my-talk"])).toEqual({
      example: "my-talk",
      times: [],
      video: true,
      fast: false,
    });
    expect(
      parseAvsyncArgs([
        "ex",
        "10",
        "4:35.5",
        "--points",
        "3",
        "--render",
        "x.mp4",
        "--source-start",
        "1:00",
        "--no-video",
      ]),
    ).toEqual({
      example: "ex",
      times: [10, 275.5],
      points: 3,
      render: "x.mp4",
      sourceStartSec: 60,
      video: false,
      fast: false,
    });
    expect(() => parseAvsyncArgs(["ex", "--bogus"])).toThrow(AvsyncError);
    expect(inferSourceStart("/x/screenshots/clip-1088-1110.mp4")).toBeCloseTo(1088 / 30);
    expect(inferSourceStart("/x/output.mp4")).toBe(0);
  });
});

const haveFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!haveFfmpeg)("avsync: measuring real audio files (ffmpeg)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "avsync-"));
  const source = path.join(dir, "source.wav");
  const same = path.join(dir, "same.wav");
  const late = path.join(dir, "late.wav");
  const early = path.join(dir, "early.wav");
  const silent = path.join(dir, "silent.wav");
  const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-v", "error", ...args]);
  // 4 s of pink noise as the source; copies in step, 42.7 ms late (silence prepended) and 42.7 ms early
  ff(["-f", "lavfi", "-i", `anoisesrc=d=4:c=pink:r=${SAMPLE_RATE}:a=0.3:s=11`, "-ac", "1", source]);
  ff(["-i", source, "-c", "copy", same]);
  ff(["-i", source, "-af", "adelay=42.7:all=1", late]);
  ff(["-i", source, "-af", "atrim=start=0.0427,asetpts=PTS-STARTPTS", early]);
  ff(["-f", "lavfi", "-i", `anullsrc=r=${SAMPLE_RATE}:cl=mono`, "-t", "4", silent]);

  it("measures ~0 ms for an identical copy", () => {
    const r = measureAudio(same, source, 1, 0);
    expect(r.audioSkipped).toBeUndefined();
    expect(r.corr).toBeGreaterThan(0.95);
    expect(Math.abs(r.audioMs!)).toBeLessThan(0.1);
  });

  it("measures +42.7 ms for audio that plays late and −42.7 ms for audio that plays early", () => {
    expect(measureAudio(late, source, 1, 0).audioMs).toBeCloseTo(42.7, 0);
    expect(measureAudio(early, source, 1, 0).audioMs).toBeCloseTo(-42.7, 0);
  });

  it("accounts for a render that starts part-way into the source", () => {
    // the early copy is the source from 42.7 ms on: told so, it is in sync
    expect(Math.abs(measureAudio(early, source, 1, 0.0427).audioMs!)).toBeLessThan(0.1);
  });

  it("skips a silent window", () => {
    expect(measureAudio(silent, source, 1, 0)).toMatchObject({ audioSkipped: "silent" });
  });
});

describe.skipIf(!haveFfmpeg)("avsync: measuring the picture (ffmpeg)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "avsync-video-"));
  const source = path.join(dir, "source.mp4");
  const render = path.join(dir, "render.mp4");
  const early = path.join(dir, "early.mp4");
  const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-v", "error", ...args]);
  // a 29.97 fps moving test pattern as the source; a 30 fps render of it, and one that starts 0.1 s in
  ff(["-f", "lavfi", "-i", "testsrc2=d=3:r=30000/1001:s=192x108", "-pix_fmt", "yuv420p", "-g", "6", source]);
  ff(["-i", source, "-vf", "fps=30", "-pix_fmt", "yuv420p", "-g", "6", render]);
  ff(["-ss", "0.1", "-i", source, "-vf", "fps=30", "-pix_fmt", "yuv420p", "-g", "6", early]);

  it("reports ~0 ms where the render shows the frame the source has on screen", () => {
    const r = measureVideo(render, source, 1, 0);
    expect(r.videoFrames).toBe(15);
    expect(r.videoMatched).toBeGreaterThanOrEqual(10);
    expect(r.videoBestMse).toBeLessThan(FRAME_MATCH_MSE);
    expect(Math.abs(r.videoMs!)).toBeLessThanOrEqual(17);
  });

  it("reports an early picture for a render that starts part-way into the source, and none when told so", () => {
    const wrong = measureVideo(early, source, 1, 0);
    expect(wrong.videoMs).toBeLessThan(-60);
    const right = measureVideo(early, source, 1, 0.1);
    expect(Math.abs(right.videoMs!)).toBeLessThanOrEqual(17);
  });
});

describe("decodeFrames", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("throws its own error, with why, when there is no ffmpeg", () => {
    vi.stubEnv("PATH", mkdtempSync(path.join(tmpdir(), "no-ffmpeg-")));
    const run = () => decodeFrames("take.mp4", 0, 1);
    expect(run).toThrow(AvsyncError);
    expect(run).toThrow("ffmpeg failed decoding frames of take.mp4: spawnSync ffmpeg ENOENT");
  });
});
