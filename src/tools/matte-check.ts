// Is a matte a person, or noise? Apple Vision on some GPUs (seen on an AMD Radeon Pro 5500M after a reboot) returns
// noise for every frame: blocky black and white with no shape (a video matte, which the encoder then keeps at ~30×
// a real one's size), or sparse speckle (a still), or at .fast an empty mask, and every layer behind the person
// shows through it. (The helpers catch an empty mask by asking the safe device about the same frame; a cached one
// cannot be told from a stretch with nobody in it, so only noise is checked here.) The Swift
// helpers (src/tools/helpers/person-matte.swift, person-matte-still.swift, subject-lift.swift) check each mask Vision gives
// them and make it again on a safe device (a low-power GPU, the Intel UHD 630 here, whose masks match the CPU's and
// come about twice as fast; the CPU when there is none, or when it gave noise too), and say so. This is the same measure in TypeScript, for a matte already made (a video matte's sidecar from before the
// check, or anything the helper missed), and what Studio has learned about the GPU, kept until the next reboot.
//
// The measure: average the matte down to CHECK_W × CHECK_H and count its connected regions (4-neighbour, 4 px or
// more, on and off), cut at half coverage and at an eighth; the larger count. A person and the background are 2 to
// 9 regions; noise is over 100. Calibration: docs/layers.md, "When the matte is noise".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The size a matte is measured at: small enough to be cheap, large enough that a person is one region. */
export const CHECK_W = 384;
export const CHECK_H = 216;
/** Over this many regions, a frame is noise. Real mattes measure 2 to 9; noise 120 and up. */
export const NOISE_REGIONS = 40;
/** The check's version: a chunk that passed records it, and a new version checks again. */
export const MATTE_CHECK = "regions@1";
/** Frames sampled from each chunk of a video matte. */
const SAMPLES = 6;
/** Regions smaller than this are not counted: a stray pixel of the encoder's is not noise. */
const MIN_AREA = 4;

/** Connected regions (4-neighbour, MIN_AREA px or more) of a grey frame cut at `level`: on and off both counted. */
export function regions(px: Uint8Array, w: number, h: number, level: number): number {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  let n = 0;
  for (let s = 0; s < w * h; s++) {
    if (seen[s]) continue;
    const on = px[s] >= level;
    let area = 0;
    seen[s] = 1;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop()!;
      area++;
      const x = i % w;
      const y = (i - x) / w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
        if (j >= 0 && !seen[j] && px[j] >= level === on) {
          seen[j] = 1;
          stack.push(j);
        }
    }
    if (area >= MIN_AREA) n++;
  }
  return n;
}

/** A frame's noise measure (already at the check's size): its regions at half coverage or an eighth, the more. */
export const matteRegions = (px: Uint8Array, w: number, h: number) =>
  Math.max(regions(px, w, h, 128), regions(px, w, h, 32));

export const isNoise = (regionCount: number) => regionCount > NOISE_REGIONS;

/** One frame of a grey video at `t` seconds, averaged down to the check's size, through ffmpeg. */
function sampleFrame(file: string, t: number): Uint8Array | undefined {
  const buf = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      ...(t > 0 ? ["-ss", t.toFixed(3)] : []),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      `scale=${CHECK_W}:${CHECK_H}:flags=area,format=gray`,
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: CHECK_W * CHECK_H * 2 },
  );
  return buf.length >= CHECK_W * CHECK_H ? new Uint8Array(buf.buffer, buf.byteOffset, CHECK_W * CHECK_H) : undefined;
}

/** The worst of a few frames spread over a matte video of `frames` frames at `rate` fps: its noise measure. */
export function matteFileRegions(file: string, frames: number, rate = 30): number {
  const n = Math.min(SAMPLES, Math.max(1, frames));
  let worst = 0;
  for (let i = 0; i < n; i++) {
    // the middle of each of n equal parts of the file
    const px = sampleFrame(file, Math.max(0, Math.floor(((i + 0.5) * frames) / n) / rate));
    if (px) worst = Math.max(worst, matteRegions(px, CHECK_W, CHECK_H));
  }
  return worst;
}

// ---- the GPU, until the next reboot ----------------------------------------------------------------------------

/** STUDIO_VISION_DEVICE=safe (or cpu): every Vision helper starts on the safe device. */
const forced = (env: NodeJS.ProcessEnv) => env.STUDIO_VISION_DEVICE === "safe" || env.STUDIO_VISION_DEVICE === "cpu";

const markerFile = () => path.join(os.homedir(), ".cache", "studio", "vision-gpu-noise");

let learned: boolean | undefined;

/**
 * This boot's id: what Studio learned about the GPU holds until it changes. `kern.bootsessionuuid` is fixed for the
 * boot and matches the system log's boot id; `kern.boottime`, used before, drifts (its seconds and microseconds move
 * during the day), and every drift made Studio forget and try the bad GPU again.
 */
function bootTime(): string {
  try {
    return execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf-8" }).trim();
  } catch {
    return "";
  }
}

/** The Vision helpers' `--compute`: "safe" when asked for, or when the GPU gave noise since the last boot. */
export function visionCompute(env: NodeJS.ProcessEnv = process.env): "default" | "safe" {
  if (forced(env)) return "safe";
  if (learned === undefined) {
    const boot = bootTime();
    try {
      learned = !!boot && existsSync(markerFile()) && readFileSync(markerFile(), "utf-8").trim() === boot;
    } catch {
      learned = false;
    }
  }
  return learned ? "safe" : "default";
}

/**
 * The GPU gave noise for `what` and it was made again on `device` (the helper's "device": "cpu" or a GPU's name):
 * one line saying so, and Vision on the safe device until the next reboot.
 */
export function gpuGaveNoise(what: string, device: string, log?: (s: string) => void): void {
  (log ?? console.warn)(
    `⚠ ${what}: Apple Vision on the GPU gave noise, not a matte; made again on ${device === "cpu" ? "the CPU" : device}` +
      (learned ? "" : " (and so until a reboot; STUDIO_VISION_DEVICE=safe forces it)"),
  );
  if (learned) return;
  learned = true;
  const boot = bootTime();
  if (!boot) return;
  try {
    mkdirSync(path.dirname(markerFile()), { recursive: true });
    writeFileSync(markerFile(), boot + "\n");
  } catch {
    // remembered for this process only
  }
}

/** For tests: set (or forget, with undefined) what this process has learned. */
export function setVisionLearned(value: boolean | undefined): void {
  learned = value;
}
