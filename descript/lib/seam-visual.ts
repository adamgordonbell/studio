/**
 * seam-visual.ts — check an export against a composition and score how visible each
 * seam is in it.
 *
 * Two jobs for `descript seams --video`:
 *   1. `probeVideo` reads the export's duration / fps / whether it has a video stream,
 *      so the caller can refuse a stale export (duration off from the composition).
 *   2. `visualScores` pulls the frames around each seam at low resolution — only at
 *      the seams, never the whole file — and returns a 0..1 difference per seam.
 *
 * The score is how much MORE the picture changes at the seam than it does between the
 * ordinary neighbouring frames around it, 0..1. Concretely: pull the ten frames
 * k−5..k+4 (k = the export frame the seam lands on), take the mean absolute grey-level
 * change between each adjacent pair, and report
 *
 *     max(change at the three boundaries around k) − median(change at the other six)
 *
 * clamped at 0. The three candidate boundaries (before k−1, before k, before k+1) are
 * there because Descript snaps cuts to frames and the accumulated composition clock can
 * land a frame off. Subtracting the local baseline is what makes the number mean the
 * same thing on a locked-off talking head (baseline ~0.01) and a walking pocket camera
 * (baseline ~0.2, where a raw adjacent-frame diff says nothing about a cut). A seam
 * that is invisible scores ~0; a hard cut on a static shot scores its full contrast.
 *
 * ffmpeg/ffprobe are shelled out to via execFile; nothing is written to disk.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Frames are scaled to this before differencing — enough to see a cut, cheap to decode. */
const W = 48;
const H = 27;

export interface VideoProbe {
  /** container duration, seconds */
  durationS: number;
  /** video stream duration when present, else the container's */
  videoDurationS: number | null;
  /** frames per second of the first video stream, null for audio-only */
  fps: number | null;
  hasVideo: boolean;
}

export async function probeVideo(file: string): Promise<VideoProbe> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=codec_type,r_frame_rate,duration",
    "-of",
    "json",
    file,
  ]);
  const j = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; r_frame_rate?: string; duration?: string }[];
  };
  const durationS = Number(j.format?.duration ?? NaN);
  const v = (j.streams ?? []).find((s) => s.codec_type === "video");
  let fps: number | null = null;
  if (v?.r_frame_rate) {
    const [n, d] = v.r_frame_rate.split("/").map(Number);
    if (n > 0 && d > 0) fps = n / d;
  }
  const videoDurationS = v?.duration ? Number(v.duration) : null;
  return { durationS, videoDurationS, fps, hasVideo: !!v && fps !== null };
}

export interface DurationCheck {
  ok: boolean;
  exportS: number;
  compS: number;
  /** export − composition, seconds */
  deltaS: number;
  /** the same delta in frames of the export (null when fps unknown) */
  deltaFrames: number | null;
  toleranceS: number;
}

/**
 * Does the export's length match the composition's? Tolerance is ~1 frame (1.5 frame
 * periods, so a one-frame encoder pad passes and a real edit does not); 50 ms when the
 * file has no frame rate.
 */
export function checkDuration(probe: VideoProbe, compS: number): DurationCheck {
  const exportS = probe.videoDurationS ?? probe.durationS;
  const toleranceS = probe.fps ? 1.5 / probe.fps : 0.05;
  const deltaS = exportS - compS;
  return {
    ok: Math.abs(deltaS) <= toleranceS,
    exportS,
    compS,
    deltaS,
    deltaFrames: probe.fps ? deltaS * probe.fps : null,
    toleranceS,
  };
}

/** Pull `count` consecutive grey frames starting at the first frame with pts >= seekS. */
async function greyFrames(file: string, seekS: number, count: number): Promise<Uint8Array[]> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      Math.max(0, seekS).toFixed(4),
      "-i",
      file,
      "-frames:v",
      String(count),
      "-vf",
      `scale=${W}:${H},format=gray`,
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 1 << 20 },
  );
  const frames: Uint8Array[] = [];
  const size = W * H;
  for (let off = 0; off + size <= stdout.length; off += size)
    frames.push(new Uint8Array(stdout.subarray(off, off + size)));
  return frames;
}

/** Mean absolute grey difference, 0..1. */
export function frameDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / (n * 255);
}

/** Frames pulled before the seam frame k (so k sits at position BEFORE in the window). */
const BEFORE = 5;
const WINDOW = 10;

/**
 * Score a window of adjacent-frame diffs where the seam boundary sits between positions
 * `at−1` and `at`: the largest of the three boundaries around it, less the median of the
 * rest. Exported for the unit test; `visualScoreAt` feeds it frames.
 */
export function seamExcess(diffs: number[], at: number): number | null {
  // diffs[i] is the change between frame i and frame i+1; the boundary before frame `at` is diffs[at−1].
  const candidates = [at - 2, at - 1, at].filter((i) => i >= 0 && i < diffs.length);
  if (candidates.length === 0) return null;
  const rest = diffs.filter((_, i) => !candidates.includes(i)).sort((a, b) => a - b);
  const baseline = rest.length === 0 ? 0 : rest[Math.floor(rest.length / 2)];
  const peak = Math.max(...candidates.map((i) => diffs[i]));
  return Math.max(0, peak - baseline);
}

/**
 * Visual score for one seam at composition time `compMs`, where k is the export frame
 * that starts at the seam. Returns null when too few frames come back to see the
 * boundary (a seam at the very end of the file).
 */
export async function visualScoreAt(file: string, compMs: number, fps: number): Promise<number | null> {
  const k = Math.round((compMs / 1000) * fps);
  const first = Math.max(0, k - BEFORE);
  // Seek to half a frame before `first` so ffmpeg's "first frame with pts >= seek" is `first`.
  const frames = await greyFrames(file, (first - 0.5) / fps, WINDOW);
  const at = k - first;
  if (frames.length < at + 1) return null;
  const diffs: number[] = [];
  for (let i = 1; i < frames.length; i++) diffs.push(frameDiff(frames[i - 1], frames[i]));
  return seamExcess(diffs, at);
}

/** Score many seams with a small worker pool; results align with the input order. */
export async function visualScores(
  file: string,
  compMsList: number[],
  fps: number,
  opts?: { concurrency?: number; onProgress?: (done: number, total: number) => void },
): Promise<(number | null)[]> {
  const out: (number | null)[] = new Array(compMsList.length).fill(null);
  const concurrency = Math.max(1, opts?.concurrency ?? 4);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < compMsList.length) {
      const i = next++;
      out[i] = await visualScoreAt(file, compMsList[i], fps);
      done++;
      opts?.onProgress?.(done, compMsList.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, compMsList.length) }, worker));
  return out;
}
