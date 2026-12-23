/**
 * seam-visual.test.ts — the export check + frame-difference score (lib/seam-visual.ts).
 *
 * Builds a 2 s synthetic clip with ffmpeg (1 s black, then 1 s white at 30 fps), so the
 * only cut is at exactly 1.000 s: the score there must be ~1 and the score inside either
 * half ~0. Skipped when ffmpeg is not installed.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDuration, frameDiff, probeVideo, seamExcess, visualScoreAt, visualScores } from "../lib/seam-visual.js";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("frameDiff", () => {
  it("is 0 for identical frames, 1 for black vs white", () => {
    const black = new Uint8Array(16).fill(0);
    const white = new Uint8Array(16).fill(255);
    expect(frameDiff(black, black)).toBe(0);
    expect(frameDiff(black, white)).toBe(1);
    expect(frameDiff(new Uint8Array(0), new Uint8Array(0))).toBe(0);
  });
});

describe("seamExcess", () => {
  // 9 diffs = a 10-frame window; the seam boundary is before position 5, i.e. diffs[4].
  it("is the peak of the three boundaries around the seam, less the median of the rest", () => {
    const still = [0.01, 0.01, 0.02, 0.01, 0.4, 0.01, 0.02, 0.01, 0.01];
    expect(seamExcess(still, 5)).toBeCloseTo(0.39, 5);
    const walking = [0.2, 0.22, 0.19, 0.21, 0.45, 0.2, 0.18, 0.21, 0.2];
    expect(seamExcess(walking, 5)).toBeCloseTo(0.25, 5);
  });
  it("reads ~0 when the seam changes no more than its neighbours", () => {
    expect(seamExcess([0.2, 0.22, 0.19, 0.21, 0.2, 0.2, 0.18, 0.21, 0.2], 5)).toBeLessThan(0.02);
    expect(seamExcess(new Array(9).fill(0.01), 5)).toBe(0);
  });
  it("catches the cut one frame either side of the computed boundary", () => {
    const cutBefore = [0.01, 0.01, 0.01, 0.5, 0.01, 0.01, 0.01, 0.01, 0.01];
    const cutAfter = [0.01, 0.01, 0.01, 0.01, 0.01, 0.5, 0.01, 0.01, 0.01];
    expect(seamExcess(cutBefore, 5)).toBeCloseTo(0.49, 5);
    expect(seamExcess(cutAfter, 5)).toBeCloseTo(0.49, 5);
    expect(seamExcess([0.01, 0.01, 0.5, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01], 5)).toBe(0); // two frames off: not this seam
  });
  it("copes with a short window at the end of a file", () => {
    expect(seamExcess([0.01, 0.6], 2)).toBeCloseTo(0.6, 5);
    expect(seamExcess([], 0)).toBeNull();
  });
});

describe("checkDuration", () => {
  const probe = { durationS: 499.37, videoDurationS: 499.366, fps: 30000 / 1001, hasVideo: true };
  it("passes within ~1 frame of the composition and reports the delta in frames", () => {
    const c = checkDuration(probe, 499.35);
    expect(c.ok).toBe(true);
    expect(c.deltaS).toBeCloseTo(0.016, 3);
    expect(c.deltaFrames).toBeCloseTo(0.48, 1);
  });
  it("fails when the export is a different cut", () => {
    const c = checkDuration(probe, 567.7);
    expect(c.ok).toBe(false);
    expect(c.deltaS).toBeLessThan(-60);
  });
  it("uses the container duration and a 50 ms tolerance for audio-only files", () => {
    const c = checkDuration({ durationS: 100.03, videoDurationS: null, fps: null, hasVideo: false }, 100);
    expect(c.ok).toBe(true);
    expect(c.deltaFrames).toBeNull();
    expect(checkDuration({ durationS: 100.2, videoDurationS: null, fps: null, hasVideo: false }, 100).ok).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg())("with a synthetic clip [needs ffmpeg]", () => {
  let dir: string;
  let clip: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "seam-visual-"));
    clip = join(dir, "cut.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x36:r=30:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=c=white:s=64x36:r=30:d=1",
        "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "6",
        clip,
      ],
      { stdio: "ignore" },
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("probes duration and fps", async () => {
    const p = await probeVideo(clip);
    expect(p.hasVideo).toBe(true);
    expect(p.fps).toBeCloseTo(30, 5);
    expect(p.durationS).toBeCloseTo(2, 1);
    expect(checkDuration(p, 2.0).ok).toBe(true);
    expect(checkDuration(p, 2.5).ok).toBe(false);
  });

  it("scores the cut near 1 and steady footage near 0", async () => {
    expect(await visualScoreAt(clip, 1000, 30)).toBeGreaterThan(0.9);
    expect(await visualScoreAt(clip, 500, 30)).toBeLessThan(0.02);
    expect(await visualScoreAt(clip, 1500, 30)).toBeLessThan(0.02);
  });

  it("tolerates the seam landing a frame off (Descript snaps cuts to frames)", async () => {
    expect(await visualScoreAt(clip, 1000 - 1000 / 30, 30)).toBeGreaterThan(0.9);
    expect(await visualScoreAt(clip, 1000 + 1000 / 30, 30)).toBeGreaterThan(0.9);
  });

  it("scores many seams in input order", async () => {
    const scores = await visualScores(clip, [500, 1000, 1500], 30, { concurrency: 2 });
    expect(scores).toHaveLength(3);
    expect(scores[0]!).toBeLessThan(0.02);
    expect(scores[1]!).toBeGreaterThan(0.9);
    expect(scores[2]!).toBeLessThan(0.02);
  });
});
