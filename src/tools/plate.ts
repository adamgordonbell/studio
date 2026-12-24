// A recording's clean plate: the room with the person removed, for the 2.5D camera move (docs/parallax.md). Measured
// once per recording and kept as an analysis sidecar beside its person matte:
//
//   <cache>/analysis/<picture hash>.plate.png            the plate (RGB, the recording's aspect, up to 1920 wide)
//   <cache>/analysis/<picture hash>.plate.coverage.png   how many samples saw each pixel of room (black: filled)
//   <cache>/analysis/<picture hash>.plate.json           locked or not, holes, how they were filled, the matches
//   <cache>/analysis/<picture hash>.near.json            a near object (a mic arm) found on the plate, or none
//   <cache>/analysis/<picture hash>.near.png             its mask (grey, the plate's size), when there is one
//   <cache>/analysis/<picture hash>.plate.far.png        the plate with it painted out
//
// Built from samples spread over the whole recording (the person leans and shifts over a take, uncovering the room
// behind them), each cut out with the Vision person matte of that one frame (src/tools/helpers/person-matte.swift), by
// src/tools/helpers/parallax-plate.py. What the person never moves off is filled by an image model when a key is there
// (src/tools/helpers/plate-inpaint), else by OpenCV. A plate of your own, `<recording>.plate.png` beside the recording, is
// used instead. Each window the move is drawn in gets a match: the gain that brings the plate to the recording's
// exposure there, read just around the person, where the plate shows.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeFileAtomic } from "../lib/atomic";
import { pictureHash } from "../lib/cache";
import { mergeRanges } from "../lib/ranges";
import { matteBinary, MatteUnavailableError, runMatte } from "./matte";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(STUDIO_ROOT, "src/tools/helpers", "parallax-plate.py");
const INPAINT = path.join(STUDIO_ROOT, "src/tools/helpers", "plate-inpaint");
const NEAR_SCRIPT = path.join(STUDIO_ROOT, "src/tools/helpers", "plate-near.py");
/** What finds the near object; matches src/tools/helpers/plate-near.py. */
export const NEAR_ANALYSER = "plate-near@1";

/** What makes the plate; a change to the sampling or the maths gets a new version. Matches src/tools/helpers/parallax-plate.py. */
export const PLATE_ANALYSER = "parallax-plate@3";
/** Samples over the whole recording: one every SAMPLE_EVERY_S, at least MIN and at most MAX. */
const SAMPLE_EVERY_S = 4;
const MIN_SAMPLES = 24;
const MAX_SAMPLES = 60;
/** Each sample is this long a stretch of the matte analyser (one frame at 30 fps). */
const SAMPLE_MS = 30;

export interface PlateMeta {
  analyser: string;
  video: string;
  /** the plate's size */
  size: [number, number];
  samples: number;
  /** the plate's camera position held still across its samples (else the move is drawn without depth) */
  locked: boolean;
  /** the spread of the plate's samples about their position, px at 1920 wide */
  shiftPx: { median: number; p90: number; max: number };
  /** camera positions among the samples (a camera bumped mid-take makes two); the plate is the windows' one */
  positions?: number;
  plateSamples?: number;
  /** windows ("a-b") whose picture sits off the plate: the camera was moved, so they are drawn flat */
  moved?: string[];
  /** windows ("a-b") where the plate is not clean just inside the person's outline (the part the move uncovers):
   * drawn as a plain slow zoom rather than with a halo round the person */
  unusable?: string[];
  /** samples left out as blank (one flat colour: the camera off, a black lead-in) */
  blank?: number;
  /** why the generated fill was not used, when it was tried (out of credit, no image, too far from the plate) */
  fillFailed?: string;
  /** the part of the frame no sample saw (the person never moved off it) */
  holes: number;
  /** how the holes were filled: "generated" (an image model), "inpaint" (OpenCV), "override" (your own plate) */
  filled: string;
  /** per window ("a-b", ms of the recording), the gain per channel that matches the plate to it */
  matches: Record<string, [number, number, number]>;
  /** wall time by stage (decode, lock, median, fill) and in total */
  seconds: Record<string, number>;
  /** the override's content hash, when one was used */
  override?: string;
  /** the inpaint setting it was built with */
  inpaint?: string;
}

export interface Plate {
  file: string;
  meta: PlateMeta;
}

/** A plate of your own beside the recording: `media/head.plate.png` for `media/head.mp4`. */
export const overrideFile = (video: string) => video.replace(/\.[^./]+$/, "") + ".plate.png";

/** STUDIO_PLATE_INPAINT: `auto` (the image model when GEMINI_API_KEY is set, else OpenCV), `gemini`, or `cv`. */
export function inpaintMode(env: NodeJS.ProcessEnv = process.env): "auto" | "gemini" | "cv" {
  const v = env.STUDIO_PLATE_INPAINT;
  return v === "gemini" || v === "cv" ? v : "auto";
}

const windowKey = ([a, b]: [number, number]) => `${Math.round(a)}-${Math.round(b)}`;

function probeDurationMs(video: string): number {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", video],
    { encoding: "utf-8" },
  );
  return Math.round(parseFloat(out) * 1000);
}

/** `n` sample times spread evenly over a recording `durMs` long, half a second in from each end. */
export function sampleTimes(durMs: number): number[] {
  const n = Math.min(MAX_SAMPLES, Math.max(MIN_SAMPLES, Math.round(durMs / 1000 / SAMPLE_EVERY_S)));
  const a = Math.min(500, durMs / 4);
  const b = durMs - a - SAMPLE_MS;
  return Array.from({ length: n }, (_, i) => Math.round(a + ((b - a) * i) / Math.max(1, n - 1)));
}

/** Three samples in each window, for its match. */
export function windowTimes(windows: [number, number][]): number[] {
  return windows.flatMap(([a, b]) => [0.15, 0.5, 0.85].map((f) => Math.round(a + (b - a) * f)));
}

/** The matte of single frames at `times` (ms), through the Vision analyser: its file and each frame's own time. */
function sampleMattes(readFrom: string, times: number[], dir: string): { matte: string; times: string; n: number } {
  const matte = path.join(dir, "samples.matte.mp4");
  const got = runMatte(readFrom, matte, mergeRanges(times.map((t) => [t, t + SAMPLE_MS])), "balanced");
  const timesFile = path.join(dir, "samples.times.json");
  writeFileSync(timesFile, JSON.stringify(got.t));
  return { matte, times: timesFile, n: got.frames };
}

function runScript(args: string[], env: NodeJS.ProcessEnv): void {
  execFileSync(SCRIPT, args, { stdio: ["ignore", "inherit", "inherit"], env });
}

/**
 * The recording's plate, with a match for every window (ms of the recording) in `windowsMs`: built, extended or
 * read from the cache. `readFrom` is the file to measure on (the recording's proxy: the same timestamps).
 */
export function ensurePlate(
  video: string,
  o: { analysisDir: string; windowsMs: [number, number][]; readFrom?: string; log?: (s: string) => void },
): Plate {
  matteBinary(); // throws MatteUnavailableError off macOS, before anything is decoded
  const hash = pictureHash(video);
  const file = path.join(o.analysisDir, `${hash}.plate.png`);
  const jsonFile = path.join(o.analysisDir, `${hash}.plate.json`);
  const own = overrideFile(video);
  const ownHash = existsSync(own)
    ? crypto.createHash("sha256").update(readFileSync(own)).digest("hex").slice(0, 16)
    : undefined;
  const mode = inpaintMode();
  let meta: PlateMeta | undefined;
  try {
    meta = JSON.parse(readFileSync(jsonFile, "utf-8")) as PlateMeta;
  } catch {
    meta = undefined;
  }
  const current =
    meta?.analyser === PLATE_ANALYSER &&
    meta.override === ownHash &&
    (!!ownHash || meta.filled !== "inpaint" || mode === "cv" || meta.inpaint === mode) &&
    existsSync(file);
  const windows = mergeRanges(o.windowsMs);
  const known = (w: [number, number]) =>
    windowKey(w) in meta!.matches || !!meta!.moved?.includes(windowKey(w)) || !!meta!.unusable?.includes(windowKey(w));
  const want = current ? windows.filter((w) => !known(w)) : windows;
  if (current && !want.length) return { file, meta: meta! };

  const readFrom = o.readFrom ?? video;
  mkdirSync(o.analysisDir, { recursive: true });
  const tmp = path.join(os.tmpdir(), `studio-plate-${hash.slice(0, 12)}-${process.pid}`);
  mkdirSync(tmp, { recursive: true });
  const t0 = Date.now();
  try {
    const windowsFile = path.join(tmp, "windows.json");
    writeFileSync(windowsFile, JSON.stringify(want));
    if (current) {
      o.log?.(`Plate: ${path.basename(video)}, matching ${want.length} new windows`);
      const s = sampleMattes(readFrom, windowTimes(want), tmp);
      runScript(
        [
          "match",
          "--video",
          readFrom,
          "--matte",
          s.matte,
          "--times",
          s.times,
          "--plate",
          file,
          "--json",
          jsonFile,
          "--windows",
          windowsFile,
        ],
        process.env,
      );
    } else {
      const samples = [...sampleTimes(probeDurationMs(readFrom)), ...windowTimes(want)].sort((a, b) => a - b);
      o.log?.(
        `Plate: ${path.basename(video)}, ${samples.length} frames sampled over the recording (Apple Vision matte, ` +
          `.balanced)${ownHash ? `; your plate ${path.basename(own)}` : ""}`,
      );
      const s = sampleMattes(readFrom, samples, tmp);
      const useModel = !ownHash && mode !== "cv" && !!process.env.GEMINI_API_KEY;
      if (mode === "gemini" && !process.env.GEMINI_API_KEY)
        o.log?.("Plate: STUDIO_PLATE_INPAINT=gemini but GEMINI_API_KEY is not set: holes are inpainted by OpenCV");
      const coverage = file.replace(/\.png$/, ".coverage.png");
      makeFileAtomic(file, (out) => {
        runScript(
          [
            "build",
            "--video",
            readFrom,
            "--matte",
            s.matte,
            "--times",
            s.times,
            "--out",
            out,
            "--coverage",
            coverage,
            "--json",
            jsonFile,
            "--windows",
            windowsFile,
            "--inpaint",
            useModel ? "gemini" : "cv",
            ...(useModel ? ["--inpaint-cmd", INPAINT] : []),
            ...(ownHash ? ["--override", own] : []),
          ],
          process.env,
        );
      });
      const m = JSON.parse(readFileSync(jsonFile, "utf-8")) as PlateMeta;
      if (m.fillFailed) o.log?.(fillFailedWarning(path.basename(video), m.fillFailed));
      m.inpaint = mode;
      m.video = path.basename(video);
      if (ownHash) m.override = ownHash;
      writeFileSync(jsonFile, JSON.stringify(m, null, 1) + "\n");
    }
  } catch (err) {
    if (err instanceof MatteUnavailableError) throw err;
    throw new Error(`plate: ${path.basename(video)}: ${(err as Error).message.split("\n")[0]}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  meta = JSON.parse(readFileSync(jsonFile, "utf-8")) as PlateMeta;
  o.log?.(
    `Plate: ${path.basename(video)} in ${((Date.now() - t0) / 1000).toFixed(0)} s: ` +
      `${meta.positions ?? 1} camera position(s), the plate's ${meta.locked ? "locked" : "NOT locked"} ` +
      `(${meta.shiftPx.p90} px), holes ${(meta.holes * 100).toFixed(1)}% (${meta.filled}), ` +
      `${Object.keys(meta.matches).length} windows matched` +
      (meta.moved?.length ? `, ${meta.moved.length} off the plate` : "") +
      (meta.unusable?.length ? `, ${meta.unusable.length} not clean round the person` : "") +
      (meta.blank ? `; ${meta.blank} blank samples left out` : ""),
  );
  return { file, meta };
}

/** The warning when the image model's fill of the plate's holes failed and OpenCV filled them instead. */
export function fillFailedWarning(video: string, why: string): string {
  return (
    `⚠ Plate: ${video}: the generated fill failed (${why}), so the holes behind the person were inpainted by ` +
    `OpenCV; stretches where that leaves the plate unclean round the person are drawn as a plain slow zoom`
  );
}

/** Why a stretch of the recording is drawn flat: the camera moved off the plate, or the plate is not clean round the
 * person there; undefined when it has a match. */
export function flatReason(meta: PlateMeta, fromMs: number, toMs: number): "moved" | "unusable" | undefined {
  if (matchFor(meta, fromMs, toMs)) return undefined;
  const overlaps = (k: string) => {
    const [a, b] = k.split("-").map(Number);
    return Math.min(b, toMs) > Math.max(a, fromMs);
  };
  return meta.unusable?.some(overlaps) ? "unusable" : "moved";
}

/** The match for a stretch of the recording: the matched window that overlaps it most. */
export function matchFor(meta: PlateMeta, fromMs: number, toMs: number): [number, number, number] | undefined {
  let best: [number, number, number] | undefined;
  let bestOverlap = 0;
  for (const [k, g] of Object.entries(meta.matches)) {
    const [a, b] = k.split("-").map(Number);
    const overlap = Math.min(b, toMs) - Math.max(a, fromMs);
    if (overlap > bestOverlap) [best, bestOverlap] = [g, overlap];
  }
  return best;
}

export interface NearMeta {
  version: string;
  /** the plate it was found on (its content hash), and the user's mask when one was used */
  plate: string;
  override?: string;
  inpaint?: string;
  found: boolean;
  how: "depth" | "override";
  objects: { area: number; step?: number; seen?: number; box?: [number, number, number, number] }[];
  /** how the room behind it was filled: "generated", "inpaint" */
  filled?: string;
  /** why the generated fill was not used, when it was tried */
  fillFailed?: string;
  seconds: Record<string, number>;
}

export interface Near {
  meta: NearMeta;
  /** the mask and the plate with the object painted out, when one was found */
  mask?: string;
  far?: string;
}

/** Your own near mask beside the recording (white = in front of the person): `media/head.near.png`. */
export const nearOverrideFile = (video: string) => video.replace(/\.[^./]+$/, "") + ".near.png";

const contentHash = (file: string) => crypto.createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);

/**
 * The static object in front of the person on the recording's plate, if there is one (a mic arm): found by a depth
 * model on the plate (src/tools/helpers/plate-near.py), or given as `<recording>.near.png`. Cached beside the plate, and
 * found again when the plate changes.
 */
export function ensureNear(video: string, plate: Plate, o: { analysisDir: string; log?: (s: string) => void }): Near {
  const hash = pictureHash(video);
  const jsonFile = path.join(o.analysisDir, `${hash}.near.json`);
  const mask = path.join(o.analysisDir, `${hash}.near.png`);
  const far = path.join(o.analysisDir, `${hash}.plate.far.png`);
  const own = nearOverrideFile(video);
  const ownHash = existsSync(own) ? contentHash(own) : undefined;
  const plateHash = contentHash(plate.file);
  const mode = inpaintMode();
  const files = (meta: NearMeta): Near => (meta.found ? { meta, mask, far } : { meta });
  let meta: NearMeta | undefined;
  try {
    meta = JSON.parse(readFileSync(jsonFile, "utf-8")) as NearMeta;
  } catch {
    meta = undefined;
  }
  if (
    meta?.version === NEAR_ANALYSER &&
    meta.plate === plateHash &&
    meta.override === ownHash &&
    (meta.filled !== "inpaint" || mode === "cv" || meta.inpaint === mode) &&
    (!meta.found || (existsSync(mask) && existsSync(far)))
  )
    return files(meta);

  const useModel = mode !== "cv" && !!process.env.GEMINI_API_KEY;
  const coverage = plate.file.replace(/\.png$/, ".coverage.png");
  const t0 = Date.now();
  try {
    execFileSync(
      NEAR_SCRIPT,
      [
        "--plate",
        plate.file,
        ...(existsSync(coverage) ? ["--coverage", coverage] : []),
        "--mask",
        mask,
        "--far",
        far,
        "--json",
        jsonFile,
        "--inpaint",
        useModel ? "gemini" : "cv",
        ...(useModel ? ["--inpaint-cmd", INPAINT] : []),
        ...(ownHash ? ["--override", own] : []),
      ],
      { stdio: ["ignore", "inherit", "inherit"], env: process.env },
    );
  } catch (err) {
    throw new Error(`near: ${path.basename(video)}: ${(err as Error).message.split("\n")[0]}`);
  }
  meta = JSON.parse(readFileSync(jsonFile, "utf-8")) as NearMeta;
  if (meta.fillFailed) o.log?.(fillFailedWarning(`${path.basename(video)} (near layer)`, meta.fillFailed));
  meta.plate = plateHash;
  meta.inpaint = mode;
  if (ownHash) meta.override = ownHash;
  writeFileSync(jsonFile, JSON.stringify(meta, null, 1) + "\n");
  const area = meta.objects.reduce((a, x) => a + x.area, 0);
  o.log?.(
    `Near: ${path.basename(video)} in ${((Date.now() - t0) / 1000).toFixed(0)} s: ` +
      (meta.found
        ? `${meta.objects.length} object(s) in front of the person, ${(area * 100).toFixed(1)}% of the frame ` +
          `(${meta.how === "override" ? path.basename(own) : "depth"}), the room behind ${meta.filled}`
        : "nothing in front of the person"),
  );
  return files(meta);
}
