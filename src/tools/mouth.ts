// The mouth track: where a recording's open mouth is on each frame, measured once and kept as an analysis sidecar,
// so teeth whitening is a shader at render (docs/effects.md) and a new strength costs no re-processing.
//
//   scripts/mouth-track.swift   Apple Vision face landmarks per frame (inner and outer lips), as JSON lines
//   openingOf                   those landmarks → the mouth opening as 8 control points
//   smoothSamples               a small Gaussian over time, so the outline does not shimmer
//   <cache>/analysis/<picture hash>.mouth.json   the track (src/compositor/mouth.ts MouthTrack), keyed by the
//                               recording's picture hash: a remux keeps it, a new picture is a new track
//
// Like `prep whiten --keep`, only what the cut shows is analysed (its keeps, padded); a cut that grows past them
// analyses only the new stretches and adds them to the track.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import type { MouthSample, MouthTrack } from "../compositor/mouth";
import type { Composition } from "../types/composition";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "mouth-track.swift");

/** What makes the track. A change to the landmarks, the opening or the smoothing gets a new version. */
export const ANALYSER = "apple-vision-landmarks/mouth-track@3";
/** The same landmarks from the one pass (src/tools/onepass.ts): the frame scaled to 1920 wide by VideoToolbox, not to
 *  960 by ffmpeg, so its points sit a few px (4K) from mouth-track's. Its own name, so a track is all one or the other. */
export const ANALYSER_ONEPASS = "apple-vision-landmarks/onepass-1920@4";
/** Seconds analysed either side of each keep, as grade-whiten.py --pad. */
const PAD_MS = 1000;
/** A mouth open less than this (lip gap / mouth width) shows no teeth: no outline. */
const MIN_OPEN = 0.05;
/** How far the opening's corners sit inside the outer lips' corners, as a fraction of the way to the centre. */
const CORNER_INSET = 0.1;
/** How much further one corner may reach past the inner lip than the other (openingOf). */
const MAX_REACH = 1.6;
/** …and at most this much of the inner lip's width (the median is 0.68, the 90th percentile 0.75). */
const MAX_REACH_INNER = 0.8;
/** Gaussian σ over time, frames. Offline, so centred: it does not lag. */
const SMOOTH_FRAMES = 1;

export class MouthUnavailableError extends Error {
  constructor(why: string) {
    super(`the mouth track cannot be made here: ${why}`);
    this.name = "MouthUnavailableError";
  }
}

/** `<analysisDir>/<hash>.mouth.json` */
export const mouthTrackFile = (analysisDir: string, hash: string) => path.join(analysisDir, `${hash}.mouth.json`);

/** The tracker, compiled once per version of its source into ~/.cache/studio/bin. Needs macOS (Vision) and swiftc. */
export function trackerBinary(): string {
  if (process.platform !== "darwin") throw new MouthUnavailableError("it needs Apple Vision (macOS)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `mouth-track-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new MouthUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

type Pt = [number, number];
const pairs = (a: number[]): Pt[] => Array.from({ length: a.length / 2 }, (_, i) => [a[2 * i], a[2 * i + 1]]);
const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const r5 = (n: number) => Math.round(n * 1e5) / 1e5;

/**
 * The mouth opening from Vision's lips (fractions of the frame, y down): 8 control points, or undefined when the
 * mouth is closed. Vision's inner lip has 6 points that cover only the middle of the mouth, so the opening takes its
 * corners from the outer lip's (a little inside them) and its upper and lower edges from the inner lip.
 */
export function openingOf(inner: number[], outer: number[]): number[] | undefined {
  const I = pairs(inner);
  const O = pairs(outer);
  if (I.length !== 6 || O.length < 6) return undefined;
  // upper edge left → right, lower edge right → left, whichever way round Vision gave them
  let upper = I.slice(0, 3);
  let lower = I.slice(3, 6);
  if (upper[0][0] > upper[2][0]) [upper, lower] = [upper.reverse(), lower.reverse()];
  if (upper.reduce((s, p) => s + p[1], 0) > lower.reduce((s, p) => s + p[1], 0))
    [upper, lower] = [lower.reverse(), upper.reverse()];
  const left = O.reduce((a, p) => (p[0] < a[0] ? p : a));
  const right = O.reduce((a, p) => (p[0] > a[0] ? p : a));
  const centre: Pt = [I.reduce((s, p) => s + p[0], 0) / 6, I.reduce((s, p) => s + p[1], 0) / 6];
  const width = Math.hypot(right[0] - left[0], right[1] - left[1]);
  const gap = Math.hypot(lower[1][0] - upper[1][0], lower[1][1] - upper[1][1]);
  if (!(width > 0) || gap / width < MIN_OPEN) return undefined;
  // A turned head puts one of Vision's outer corners out on the cheek: a corner reaching much further past the
  // inner lip than the other one does is brought in to MAX_REACH times the other's reach.
  const reach = (c: Pt, a: Pt, b: Pt) => Math.hypot(c[0] - (a[0] + b[0]) / 2, c[1] - (a[1] + b[1]) / 2);
  const rl = reach(left, upper[0], lower[2]);
  const rr = reach(right, upper[2], lower[0]);
  const clamp = (c: Pt, a: Pt, b: Pt, r: number, other: number): Pt => {
    const end: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    return r > MAX_REACH * other + 0.005 ? lerp(end, c, (MAX_REACH * other) / r) : c;
  };
  // and neither reaches further than MAX_REACH_INNER of the inner lip's width (typically 0.7)
  const innerW = Math.hypot(upper[2][0] - upper[0][0], upper[2][1] - upper[0][1]);
  const cap = MAX_REACH_INNER * innerW;
  const l = clamp(left, upper[0], lower[2], rl, Math.min(rr, cap / MAX_REACH));
  const r = clamp(right, upper[2], lower[0], rr, Math.min(rl, cap / MAX_REACH));
  const pts = [lerp(l, centre, CORNER_INSET), ...upper, lerp(r, centre, CORNER_INSET), ...lower];
  return pts.flatMap(([x, y]) => [r5(x), r5(y)]);
}

/** A Gaussian over time on each control point, within runs of consecutive frames that all have a mouth. */
export function smoothSamples(samples: MouthSample[], sigma = SMOOTH_FRAMES): MouthSample[] {
  const rad = Math.ceil(sigma * 2);
  const w = Array.from({ length: 2 * rad + 1 }, (_, i) => Math.exp(-((i - rad) ** 2) / (2 * sigma * sigma)));
  return samples.map((s, i) => {
    if (!s.m) return s;
    const acc = new Array<number>(s.m.length).fill(0);
    let total = 0;
    for (const dir of [-1, 1])
      for (let k = dir === 1 ? 0 : -1; Math.abs(k) <= rad; k += dir) {
        const n = samples[i + k];
        // stop at a frame with no mouth, or a gap in time (another stretch of the recording)
        if (!n?.m || Math.abs(n.t - s.t) > (Math.abs(k) + 0.5) * 50) break;
        n.m.forEach((v, j) => (acc[j] += v * w[k + rad]));
        total += w[k + rad];
      }
    return { t: s.t, m: acc.map((v) => r5(v / total)) };
  });
}

/** Sorted, merged ranges. */
export function mergeRanges(rs: [number, number][], gapMs = 0): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...rs].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gapMs) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of `want` that `have` does not cover. */
export function missingRanges(want: [number, number][], have: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of mergeRanges(want)) {
    let cur = a;
    for (const [ha, hb] of mergeRanges(have)) {
      if (hb <= cur || ha >= b) continue;
      if (ha > cur) out.push([cur, ha]);
      cur = Math.max(cur, hb);
    }
    if (cur < b) out.push([cur, b]);
  }
  return out;
}

export function readMouthTrack(file: string): MouthTrack | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as MouthTrack;
  } catch {
    return undefined;
  }
}

export interface MouthRun {
  samples: MouthSample[];
  frames: number;
  seconds: number;
  visionSeconds: number;
}

/** mouth-track's lines ({"t", "inner", "outer", …} per frame; a summary line, if any, is skipped): the samples,
 *  each its mouth opening, smoothed. analyse-onepass.swift writes the same lines. */
export function mouthSamples(lines: string): MouthSample[] {
  const raw: MouthSample[] = [];
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    const j = JSON.parse(line) as { t?: number; inner?: number[]; outer?: number[]; done?: number };
    if (j.done !== undefined || j.t === undefined) continue;
    const m = j.inner && j.outer ? openingOf(j.inner, j.outer) : undefined;
    raw.push(m ? { t: Math.round(j.t * 1000) / 1000, m } : { t: Math.round(j.t * 1000) / 1000 });
  }
  raw.sort((a, b) => a.t - b.t);
  return smoothSamples(raw);
}

/** Run the tracker over `ranges` (ms of the file) of `video`: smoothed samples, and its own timing. */
export function trackMouth(video: string, ranges: [number, number][] | undefined): MouthRun {
  const args = [
    video,
    ...(ranges ?? []).flatMap(([a, b]) => ["--range", `${(a / 1000).toFixed(3)}-${(b / 1000).toFixed(3)}`]),
  ];
  const out = execFileSync(trackerBinary(), args, {
    encoding: "utf-8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let summary = { done: 0, seconds: 0, vision_seconds: 0 };
  for (const line of out.split("\n")) {
    if (line.includes('"done"')) summary = JSON.parse(line) as typeof summary;
  }
  return {
    samples: mouthSamples(out),
    frames: summary.done,
    seconds: summary.seconds,
    visionSeconds: summary.vision_seconds,
  };
}

/**
 * The recording's mouth track, covering `keepsMs` (padded; the whole file when none), made or extended as needed.
 * `readFrom` is the file the landmarks are measured on: the recording's proxy when it has one (same timestamps,
 * a quarter of the pixels to decode). Returns the track's file.
 *
 * `analyser` and `run` are how the one pass (src/tools/onepass.ts) makes it: a track made by another analyser is
 * replaced, not extended; `run` gets the stretches still missing (undefined: the whole file).
 */
export function ensureMouthTrack(
  video: string,
  o: {
    analysisDir: string;
    readFrom?: string;
    keepsMs?: [number, number][];
    log?: (s: string) => void;
    hash?: string;
    analyser?: string;
    run?: (todo: [number, number][] | undefined) => MouthRun;
  },
): string {
  const hash = o.hash ?? pictureHash(video);
  const analyser = o.analyser ?? ANALYSER;
  const file = mouthTrackFile(o.analysisDir, hash);
  const old = readMouthTrack(file);
  const track: MouthTrack =
    old?.analyser === analyser && old.hash === hash
      ? old
      : { version: 1, analyser, video: path.basename(video), hash, ranges: [], samples: [] };
  const todo = missingRanges(mouthWant(o.keepsMs), track.ranges);
  if (!todo.length) return file;
  const whole = todo.length === 1 && todo[0][1] === Number.MAX_SAFE_INTEGER && todo[0][0] === 0;
  const secs = todo.reduce((n, [a, b]) => n + (b - a), 0) / 1000;
  o.log?.(
    `Mouth track: ${path.basename(video)}, ${whole ? "the whole recording" : `${secs.toFixed(0)} s in ${todo.length} stretches`} (Apple Vision)`,
  );
  const t0 = Date.now();
  const got = (o.run ?? ((rs) => trackMouth(o.readFrom ?? video, rs)))(whole ? undefined : todo);
  const lastT = got.samples.at(-1)?.t ?? 0;
  track.ranges = mergeRanges([...track.ranges, ...(whole ? [[0, lastT + 1] as [number, number]] : todo)]);
  const byT = new Map(track.samples.map((s) => [s.t, s]));
  for (const s of got.samples) byT.set(s.t, s);
  track.samples = [...byT.values()].sort((a, b) => a.t - b.t);
  mkdirSync(o.analysisDir, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(track) + "\n");
  renameSync(`${file}.tmp`, file);
  const per = got.frames ? ((Date.now() - t0) / got.frames).toFixed(0) : "?";
  o.log?.(
    `Mouth track: ${got.frames} frames in ${((Date.now() - t0) / 1000).toFixed(0)} s (${per} ms a frame) → ${path.basename(file)}`,
  );
  return file;
}

/** The stretches (ms of the recording) the mouth track wants for a cut's keeps: each padded and joined; the whole
 *  file (0 to MAX_SAFE_INTEGER) when there are none. */
export function mouthWant(keepsMs: [number, number][] | undefined): [number, number][] {
  return keepsMs?.length
    ? mergeRanges(
        keepsMs.map(([a, b]) => [Math.max(0, a - PAD_MS), b + PAD_MS]),
        3000,
      )
    : [[0, Number.MAX_SAFE_INTEGER]];
}

/** The mouth tracks a composition's teeth effects name (props.teeth.track), read from under publicDir. */
export function loadMouthTracks(composition: Composition, publicDir: string): Record<string, MouthTrack> {
  const out: Record<string, MouthTrack> = {};
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      const track = (e.props as { teeth?: { track?: string } } | undefined)?.teeth?.track;
      if (!track || track in out) continue;
      const t = readMouthTrack(path.resolve(publicDir, track));
      if (t) out[track] = t;
      else console.warn(`⚠ teeth: no mouth track at ${track}: not whitened`);
    }
  return out;
}
