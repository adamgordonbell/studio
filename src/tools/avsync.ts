// avsync: is the rendered video's audio where the source's is?
//
// Port of the scratch scripts avsync.py / vsync.py that found Remotion's 42.7 ms AAC priming delay
// (see fixAacPriming in cli.ts). At N points spread over the render, a window of the render's audio
// is cross-correlated (FFT, 48 kHz mono) against the same stretch of the script's primary video
// source; the lag is the render's audio offset, + meaning it plays late. Near-silent windows and
// weak matches are set aside. The picture is checked the same way, frame by frame against the
// source's frames, but only reported where a frame matches the source nearly exactly: an overlay,
// the deck, a PiP or a zoom on screen makes the frame match meaningless, and those points say so.
//
// The measurement assumes the render's clock is the source's (a full render, or a clip from frame 0;
// a `clip-<a>-<b>.mp4` starts at frame a, which --source-start overrides).

import { existsSync, realpathSync, statSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { FPS } from "../compositor/frames";
import { clockOfSeconds } from "../lib/clock";
import { scriptFor } from "../project";

export class AvsyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvsyncError";
  }
}

export const SAMPLE_RATE = 48000;
/** Audio window measured at each point, seconds */
export const WINDOW_SEC = 2;
/** How far either side the source is searched, seconds (the offset must be within ±this) */
export const SEARCH_SEC = 0.25;
/** Offsets within ±this many ms count as in sync */
export const TOLERANCE_MS = 2;
/** A normalised correlation peak below this is no match (music, silence, different audio) */
export const MIN_CORR = 0.4;
/** A window whose RMS (16-bit scale) is below this is near-silent and skipped */
export const SILENCE_RMS = 150;
/** A frame whose mean squared difference (0–255 grey, 48×36) to its best source frame is under this matches it */
export const FRAME_MATCH_MSE = 25;

// ---------------------------------------------------------------------------
// FFT cross-correlation
// ---------------------------------------------------------------------------

/** In-place iterative radix-2 FFT; `re`/`im` lengths must be a power of two. inverse: unscaled. */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  if (n !== im.length || (n & (n - 1)) !== 0) throw new Error("fft: length must be a power of two");
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export interface Correlation {
  /** Lag (samples) at which `a` best matches `b`: a[i] ≈ b[lag + i] */
  lag: number;
  /** Normalised correlation at that lag, 0–1 */
  corr: number;
}

/**
 * Where the short signal `a` sits inside the longer `b`: the lag maximising the normalised
 * cross-correlation Σ a[i]·b[lag+i] / (‖a‖·‖b[lag..lag+|a|)‖), over lags 0..|b|−|a|.
 */
export function crossCorrelate(a: Float64Array, b: Float64Array): Correlation {
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb < la) throw new Error("crossCorrelate: b must be at least as long as a");
  let n = 1;
  while (n < la + lb) n <<= 1;
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(a);
  br.set(b);
  fft(ar, ai);
  fft(br, bi);
  // conj(A) · B → inverse gives c[k] = Σ a[i] b[i+k]
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i];
    const im = ar[i] * bi[i] - ai[i] * br[i];
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  let normA = 0;
  for (let i = 0; i < la; i++) normA += a[i] * a[i];
  normA = Math.sqrt(normA);
  const prefix = new Float64Array(lb + 1);
  for (let i = 0; i < lb; i++) prefix[i + 1] = prefix[i] + b[i] * b[i];
  let best = 0;
  let bestCorr = -Infinity;
  for (let k = 0; k <= lb - la; k++) {
    const normB = Math.sqrt(prefix[k + la] - prefix[k]);
    const denom = normA * normB;
    const c = denom > 0 ? ar[k] / n / denom : 0;
    if (c > bestCorr) {
      bestCorr = c;
      best = k;
    }
  }
  return { lag: best, corr: Math.max(0, Math.min(1, bestCorr)) };
}

// ---------------------------------------------------------------------------
// ffmpeg / ffprobe
// ---------------------------------------------------------------------------

export interface MediaInfo {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  fps?: number;
}

export function probe(file: string): MediaInfo {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration:stream=codec_type,r_frame_rate", "-of", "json", file],
    { encoding: "utf-8" },
  );
  const json = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: { codec_type: string; r_frame_rate?: string }[];
  };
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  let fps: number | undefined;
  if (video?.r_frame_rate) {
    const [num, den] = video.r_frame_rate.split("/").map(Number);
    if (num && den) fps = num / den;
  }
  return {
    durationSec: parseFloat(json.format?.duration ?? "0"),
    hasVideo: video !== undefined,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    fps,
  };
}

/** `durSec` of a file's audio from `startSec`, decoded to mono SAMPLE_RATE 16-bit samples. */
export function decodeAudio(file: string, startSec: number, durSec: number): Float64Array {
  const buf = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      startSec.toFixed(6),
      "-t",
      durSec.toFixed(6),
      "-i",
      file,
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "s16le",
      "-",
    ],
    { maxBuffer: 1 << 28 },
  );
  const int16 = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
  return Float64Array.from(int16);
}

export interface Frame {
  /** Time in the file, seconds */
  timeSec: number;
  pixels: Uint8Array;
}

const FRAME_W = 48;
const FRAME_H = 36;

/** The frames of `durSec` from `startSec`, as 48×36 grey with their exact times in the file. */
export function decodeFrames(file: string, startSec: number, durSec: number): Frame[] {
  const res = spawnSync(
    "ffmpeg",
    [
      "-v",
      "info",
      "-nostats",
      "-ss",
      startSec.toFixed(6),
      "-t",
      durSec.toFixed(6),
      "-i",
      file,
      "-an",
      "-vf",
      `scale=${FRAME_W}:${FRAME_H},format=gray,showinfo`,
      // one output frame per decoded frame: the rawvideo muxer would otherwise pad to a constant
      // rate, duplicating the first frame and putting every frame one behind its showinfo line
      "-fps_mode",
      "passthrough",
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: 1 << 28 },
  );
  if (res.status !== 0) {
    const why = res.stderr?.toString().trim() ? res.stderr.toString() : (res.error?.message ?? "");
    throw new AvsyncError(`ffmpeg failed decoding frames of ${file}: ${why.slice(-400)}`);
  }
  // showinfo's pts_time is relative to the seek point, so the frame's time in the file is startSec + it
  const times = [...res.stderr.toString().matchAll(/pts_time:\s*(-?[\d.]+)/g)].map((m) => startSec + parseFloat(m[1]));
  const size = FRAME_W * FRAME_H;
  const count = Math.floor(res.stdout.length / size);
  if (count !== times.length)
    throw new AvsyncError(`ffmpeg wrote ${count} frames of ${file} but timed ${times.length}`);
  const frames: Frame[] = [];
  for (let i = 0; i < count; i++)
    frames.push({ timeSec: times[i], pixels: res.stdout.subarray(i * size, (i + 1) * size) });
  return frames;
}

// ---------------------------------------------------------------------------
// Measuring one point
// ---------------------------------------------------------------------------

export interface PointResult {
  /** Time in the render, seconds */
  timeSec: number;
  /** Audio offset, ms: + = the render's audio plays late (behind the source's clock) */
  audioMs?: number;
  corr?: number;
  rms: number;
  /** Why there is no audio measurement */
  audioSkipped?: "silent" | "weak match";
  /** Picture offset, ms, same sign; only where the frames match the source nearly exactly */
  videoMs?: number;
  /** Frames matched out of frames compared */
  videoMatched: number;
  videoFrames: number;
  /** Best (lowest) frame distance seen, for the report */
  videoBestMse?: number;
}

export function rms(samples: Float64Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length);
}

/**
 * The render's audio offset at `timeSec`: a WINDOW_SEC window of the render against the source
 * around `timeSec + sourceStartSec`, searched ±SEARCH_SEC.
 */
export function measureAudio(
  render: string,
  source: string,
  timeSec: number,
  sourceStartSec: number,
  windowSec = WINDOW_SEC,
): Pick<PointResult, "audioMs" | "corr" | "rms" | "audioSkipped"> {
  const a = decodeAudio(render, timeSec, windowSec);
  const level = rms(a);
  if (level < SILENCE_RMS) return { rms: level, audioSkipped: "silent" };
  const srcStart = timeSec + sourceStartSec - SEARCH_SEC;
  const b = decodeAudio(source, Math.max(0, srcStart), windowSec + 2 * SEARCH_SEC);
  if (b.length < a.length) return { rms: level, audioSkipped: "weak match" };
  const { lag, corr } = crossCorrelate(a, b);
  if (corr < MIN_CORR) return { rms: level, corr, audioSkipped: "weak match" };
  // a[i] ≈ b[lag+i]: the render at t holds the source at (t + sourceStart − SEARCH + lag/rate), so the
  // render is late by SEARCH − lag/rate
  const audioMs = (SEARCH_SEC - lag / SAMPLE_RATE) * 1000 + (srcStart < 0 ? srcStart * 1000 : 0);
  return { audioMs, corr, rms: level };
}

/**
 * The picture's offset at `timeSec` from the frames that match a source frame nearly exactly.
 * Compares half a second of the render's frames against the source ±SEARCH_SEC around them.
 */
export function measureVideo(
  render: string,
  source: string,
  timeSec: number,
  sourceStartSec: number,
): Pick<PointResult, "videoMs" | "videoMatched" | "videoFrames" | "videoBestMse"> {
  const span = 0.5;
  const rf = decodeFrames(render, timeSec, span);
  const srcStart = Math.max(0, timeSec + sourceStartSec - SEARCH_SEC);
  const sf = decodeFrames(source, srcStart, span + 2 * SEARCH_SEC);
  if (rf.length === 0 || sf.length === 0) return { videoMatched: 0, videoFrames: rf.length };
  const srcFrameSec = sf.length > 1 ? (sf[sf.length - 1].timeSec - sf[0].timeSec) / (sf.length - 1) : 1 / 30;
  const shifts: number[] = [];
  let best = Infinity;
  for (const f of rf) {
    let bestD = Infinity;
    let bestJ = 0;
    for (const [j, s] of sf.entries()) {
      let d = 0;
      for (let i = 0; i < f.pixels.length; i++) {
        const diff = f.pixels[i] - s.pixels[i];
        d += diff * diff;
      }
      d /= f.pixels.length;
      if (d < bestD) {
        bestD = d;
        bestJ = j;
      }
    }
    best = Math.min(best, bestD);
    if (bestD >= FRAME_MATCH_MSE) continue;
    // The source shows frame j from its pts to the next frame's. A render frame at t that shows it
    // is exact when t falls in that span (a 30 fps render of a 29.97 fps source picks the frame on
    // screen at t, not the nearest); outside it, the picture is at least that far late or early.
    const t = f.timeSec + sourceStartSec;
    const from = sf[bestJ].timeSec;
    const to = bestJ + 1 < sf.length ? sf[bestJ + 1].timeSec : from + srcFrameSec;
    shifts.push(t < from ? (t - from) * 1000 : t >= to ? (t - to) * 1000 : 0);
  }
  const result = { videoMatched: shifts.length, videoFrames: rf.length, videoBestMse: best };
  if (shifts.length < 5) return result;
  shifts.sort((x, y) => x - y);
  return { ...result, videoMs: shifts[Math.floor(shifts.length / 2)] };
}

// ---------------------------------------------------------------------------
// The whole check
// ---------------------------------------------------------------------------

export interface AvsyncOptions {
  render: string;
  source: string;
  /** Where in the source the render's t=0 is, seconds */
  sourceStartSec: number;
  /** Times in the render to measure at; picked when omitted */
  times?: number[];
  points?: number;
  video?: boolean;
}

export interface AvsyncReport {
  render: string;
  source: string;
  renderInfo: MediaInfo;
  sourceInfo: MediaInfo;
  sourceStartSec: number;
  windowSec: number;
  /** The source file was modified after the render was written */
  sourceNewer: boolean;
  points: PointResult[];
  verdict: Verdict;
}

export interface Verdict {
  status: "in sync" | "out of sync" | "unmeasured";
  measured: number;
  outside: number;
  medianMs?: number;
  minMs?: number;
  maxMs?: number;
}

/** `n` times spread over a render of `durationSec`, each leaving room for its window. */
export function pickPoints(durationSec: number, n: number, windowSec: number): number[] {
  const usable = durationSec - windowSec - 0.05;
  if (usable <= 0) return [];
  const count = Math.max(1, Math.min(n, Math.floor(usable / windowSec) + 1));
  const times: number[] = [];
  for (let k = 0; k < count; k++) times.push(Math.round(((usable * (k + 0.5)) / count) * 1000) / 1000);
  return times;
}

export function verdict(points: PointResult[]): Verdict {
  const offsets = points.map((p) => p.audioMs).filter((v): v is number => v !== undefined);
  if (offsets.length === 0) return { status: "unmeasured", measured: 0, outside: 0 };
  const sorted = [...offsets].sort((a, b) => a - b);
  const outside = offsets.filter((v) => Math.abs(v) > TOLERANCE_MS).length;
  return {
    status: outside === 0 ? "in sync" : "out of sync",
    measured: offsets.length,
    outside,
    medianMs: sorted[Math.floor(sorted.length / 2)],
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
  };
}

export function avsync(opts: AvsyncOptions): AvsyncReport {
  for (const f of [opts.render, opts.source]) if (!existsSync(f)) throw new AvsyncError(`Missing ${f}`);
  const renderInfo = probe(opts.render);
  const sourceInfo = probe(opts.source);
  if (!renderInfo.hasAudio) throw new AvsyncError(`${opts.render} has no audio`);
  if (!sourceInfo.hasAudio) throw new AvsyncError(`${opts.source} has no audio`);
  // a short render (a clip) gets a shorter window rather than no measurement
  const windowSec = Math.max(0.5, Math.min(WINDOW_SEC, renderInfo.durationSec - 2 * SEARCH_SEC - 0.1));
  if (renderInfo.durationSec < windowSec + 0.1)
    throw new AvsyncError(`${opts.render} is too short to measure (${renderInfo.durationSec.toFixed(2)} s)`);
  const times = opts.times ?? pickPoints(renderInfo.durationSec, opts.points ?? 10, windowSec);
  const checkVideo = (opts.video ?? true) && renderInfo.hasVideo && sourceInfo.hasVideo;

  const points: PointResult[] = [];
  for (let t of times) {
    t = Math.min(Math.max(0, t), Math.max(0, renderInfo.durationSec - windowSec));
    let audio = measureAudio(opts.render, opts.source, t, opts.sourceStartSec, windowSec);
    // a silent window: try a little later before giving up on the point
    for (let tries = 0; audio.audioSkipped === "silent" && tries < 2; tries++) {
      const later = t + windowSec / 2;
      if (later + windowSec > renderInfo.durationSec) break;
      const again = measureAudio(opts.render, opts.source, later, opts.sourceStartSec, windowSec);
      if (again.audioSkipped !== "silent") {
        t = later;
        audio = again;
      }
    }
    const video = checkVideo
      ? measureVideo(opts.render, opts.source, t, opts.sourceStartSec)
      : { videoMatched: 0, videoFrames: 0 };
    points.push({ timeSec: t, ...audio, ...video });
  }

  const sourceNewer = statSync(opts.source).mtimeMs > statSync(opts.render).mtimeMs;
  return {
    render: opts.render,
    source: opts.source,
    renderInfo,
    sourceInfo,
    sourceStartSec: opts.sourceStartSec,
    windowSec,
    sourceNewer,
    points,
    verdict: verdict(points),
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const clock = (sec: number): string => clockOfSeconds(sec, 1);
const signed = (ms: number, digits = 1): string => `${ms >= 0 ? "+" : "−"}${Math.abs(ms).toFixed(digits)} ms`;

export function formatReport(r: AvsyncReport): string {
  const lines: string[] = [];
  const fps = r.renderInfo.fps ? `, ${r.renderInfo.fps.toFixed(2)} fps` : "";
  lines.push(`  render  ${r.render}  (${r.renderInfo.durationSec.toFixed(2)} s${fps})`);
  lines.push(
    `  source  ${r.source}  (${r.sourceInfo.durationSec.toFixed(1)} s)` +
      (r.sourceStartSec ? `, the render starts at ${r.sourceStartSec.toFixed(3)} s of it` : ""),
  );
  if (r.sourceNewer) {
    lines.push(
      `  ⚠ the source was modified after the render was written: the render may have been made from a different file, and its offset from this one means nothing`,
    );
  }
  lines.push("");
  lines.push(
    `  ${"time".padEnd(7)} ${"audio".padStart(10)} ${"corr".padStart(6)}   ${"picture".padStart(10)}   ${"audio−picture".padStart(13)}`,
  );
  for (const p of r.points) {
    const audio = p.audioMs !== undefined ? signed(p.audioMs) : `(${p.audioSkipped ?? "?"})`;
    const corr = p.corr !== undefined ? p.corr.toFixed(2) : "";
    let video: string;
    let diff = "";
    if (p.videoFrames === 0) video = "";
    else if (p.videoMs !== undefined) {
      video = `${signed(p.videoMs, 0)} ${p.videoMatched}/${p.videoFrames}`;
      if (p.audioMs !== undefined) diff = signed(p.audioMs - p.videoMs);
    } else video = `· ${p.videoMatched}/${p.videoFrames}`;
    lines.push(
      `  ${clock(p.timeSec).padEnd(7)} ${audio.padStart(10)} ${corr.padStart(6)}   ${video.padStart(10)}   ${diff.padStart(13)}`,
    );
  }
  if (r.points.some((p) => p.videoFrames > 0)) {
    lines.push("");
    lines.push(
      `  picture: the least offset that puts a source frame on screen when the render shows it, from the frames`,
      `  that match one nearly exactly (n/frames); a 30 fps render of a 29.97 fps source shows up to ±17 ms here`,
      `  by itself. · = too few match (an overlay, the deck, a PiP or a zoom on screen): no picture measurement`,
    );
  }
  lines.push("");
  const v = r.verdict;
  if (v.status === "unmeasured") lines.push(`✗ nothing measured: every window was silent or matched no source audio`);
  else if (v.status === "in sync")
    lines.push(
      `✓ in sync: audio within ±${TOLERANCE_MS} ms at all ${v.measured} points (median ${signed(v.medianMs!)})`,
    );
  else {
    const late = v.medianMs! > 0 ? "late" : "early";
    lines.push(
      `✗ out of sync: audio ${signed(Math.abs(v.medianMs!)).slice(1)} ${late} (median; ${signed(v.minMs!)} to ${signed(v.maxMs!)}), ` +
        `${v.outside} of ${v.measured} points outside ±${TOLERANCE_MS} ms`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

export interface AvsyncArgs {
  example?: string;
  times: number[];
  points?: number;
  render?: string;
  sourceStartSec?: number;
  video: boolean;
  fast: boolean;
}

/** Time in seconds from "275", "4:35" or "4:35.5" */
function parseTime(s: string): number {
  const parts = s.split(":");
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) throw new AvsyncError(`Bad time '${s}': use seconds or m:ss`);
  return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

/** `<example> [times…] [--points N] [--render file] [--source-start s] [--no-video] [--fast]` */
export function parseAvsyncArgs(args: string[]): AvsyncArgs {
  const out: AvsyncArgs = { times: [], video: true, fast: false };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new AvsyncError(`${a} needs a value`);
      return v;
    };
    if (a === "--points") out.points = parseInt(value(), 10);
    else if (a === "--render") out.render = value();
    else if (a === "--source-start") out.sourceStartSec = parseTime(value());
    else if (a === "--no-video") out.video = false;
    else if (a === "--fast") out.fast = true;
    else if (a.startsWith("--")) throw new AvsyncError(`Unknown option ${a}`);
    else positional.push(a);
  }
  out.example = positional[0];
  out.times = positional.slice(1).map(parseTime);
  return out;
}

/** A render named `clip-<a>-<b>.mp4` starts at frame a of the composition's timeline. */
export function inferSourceStart(render: string): number {
  const m = /^clip-(\d+)-\d+\.mp4$/.exec(path.basename(render));
  return m ? parseInt(m[1], 10) / FPS : 0;
}

/** The script's primary video: the first VIDEO that is a real recording (not a Slidev deck), symlinks resolved. */
export function primarySource(projectDir: string, videos: { src: string }[]): string {
  const decl = videos.find((v) => !v.src.endsWith(".md")) ?? videos[0];
  if (!decl) throw new AvsyncError(`${scriptFor(projectDir)} declares no VIDEO`);
  const file = path.resolve(projectDir, decl.src);
  if (!existsSync(file)) throw new AvsyncError(`Missing primary video ${file}`);
  return realpathSync(file);
}
