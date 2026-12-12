// A recording's person matte: where the person is on each frame, measured once and kept as an analysis sidecar, so
// any layer can sit behind the person and the native renderer cuts the person out at composite time
// (docs/layers.md). Nothing is baked into a picture file.
//
//   scripts/person-matte.swift   Apple Vision person segmentation (.accurate) per frame, grey H.264 out
//   <cache>/analysis/<picture hash>.person.json      the index (src/compositor/matte.ts MatteIndex)
//   <cache>/analysis/<picture hash>.person.<n>.mp4   the matte, one file per analysis run
//
// Keyed by the recording's picture hash, as the mouth track is: a remux keeps it, a new picture is a new matte. Only
// the stretches a layer marked `behind` is over are analysed (padded); a later stretch is analysed into a new file
// and added to the index, and nothing already made is re-encoded.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import type { MatteIndex } from "../compositor/matte";
import type { Composition } from "../types/composition";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "person-matte.swift");

/** What makes the matte. A change to the model, the smoothing or the encoding gets a new version. */
export const MATTE_ANALYSER = "apple-vision-person/accurate@1";
/** Seconds analysed either side of each stretch asked for. */
const PAD_MS = 500;
/** Stretches closer than this are analysed as one (a new ffmpeg seek costs more than the frames between). */
const JOIN_MS = 2000;

export class MatteUnavailableError extends Error {
  constructor(why: string) {
    super(`the person matte cannot be made here: ${why}`);
    this.name = "MatteUnavailableError";
  }
}

/** `<analysisDir>/<hash>.<name>.json` */
export const matteIndexFile = (analysisDir: string, hash: string, name = "person") =>
  path.join(analysisDir, `${hash}.${name}.json`);

/** The analyser, compiled once per version of its source into ~/.cache/studio/bin. Needs macOS (Vision) and swiftc. */
export function matteBinary(): string {
  if (process.platform !== "darwin") throw new MatteUnavailableError("it needs Apple Vision (macOS)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `person-matte-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new MatteUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

/** Sorted, merged ranges; ranges closer than `gapMs` join. (The same as src/tools/mouth.ts's, on native-effects.) */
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

export function readMatteIndex(file: string): MatteIndex | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as MatteIndex;
  } catch {
    return undefined;
  }
}

/** Run the analyser over `ranges` (ms of the file) of `video` into `out`: each matte frame's time, and its timing. */
export function runMatte(
  video: string,
  out: string,
  ranges: [number, number][],
): { t: number[]; size: [number, number]; frames: number; seconds: number; visionSeconds: number } {
  const args = [
    video,
    "--out",
    out,
    ...ranges.flatMap(([a, b]) => ["--range", `${(a / 1000).toFixed(3)}-${(b / 1000).toFixed(3)}`]),
  ];
  const stdout = execFileSync(matteBinary(), args, {
    encoding: "utf-8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const t: number[] = [];
  let summary = { done: 0, seconds: 0, vision_seconds: 0, size: [0, 0] as [number, number] };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const j = JSON.parse(line) as { t?: number; done?: number };
    if (j.done !== undefined) summary = j as typeof summary;
    else if (j.t !== undefined) t.push(j.t);
  }
  if (t.length !== summary.done) throw new Error(`person-matte: ${t.length} times for ${summary.done} frames`);
  return {
    t,
    size: summary.size,
    frames: summary.done,
    seconds: summary.seconds,
    visionSeconds: summary.vision_seconds,
  };
}

/**
 * The recording's person matte, covering `rangesMs` (ms of the recording, padded), made or extended as needed.
 * `readFrom` is the file the matte is measured on (the recording's proxy, when there is one: same timestamps).
 * Returns the index's file, or undefined when there was nothing to analyse.
 */
export function ensureMatte(
  video: string,
  o: { analysisDir: string; rangesMs: [number, number][]; readFrom?: string; log?: (s: string) => void },
): string | undefined {
  const hash = pictureHash(video);
  const file = matteIndexFile(o.analysisDir, hash);
  const old = readMatteIndex(file);
  const index: MatteIndex =
    old?.analyser === MATTE_ANALYSER && old.hash === hash
      ? old
      : {
          version: 1,
          analyser: MATTE_ANALYSER,
          name: "person",
          video: path.basename(video),
          hash,
          size: [0, 0],
          ranges: [],
          chunks: [],
        };
  const want = mergeRanges(
    o.rangesMs.map(([a, b]) => [Math.max(0, a - PAD_MS), b + PAD_MS]),
    JOIN_MS,
  );
  if (!want.length) return existsSync(file) ? file : undefined;
  const todo = missingRanges(want, index.ranges);
  if (!todo.length) return file;
  const secs = todo.reduce((n, [a, b]) => n + (b - a), 0) / 1000;
  o.log?.(`Person matte: ${path.basename(video)}, ${secs.toFixed(0)} s in ${todo.length} stretches (Apple Vision)`);
  mkdirSync(o.analysisDir, { recursive: true });
  const n = index.chunks.length ? Math.max(...index.chunks.map((c) => Number(c.file.split(".").at(-2)) + 1)) : 0;
  const chunkName = `${hash}.person.${n}.mp4`;
  const chunkPath = path.join(o.analysisDir, chunkName);
  const t0 = Date.now();
  let got;
  try {
    got = runMatte(o.readFrom ?? video, `${chunkPath}.tmp.mp4`, todo);
  } catch (err) {
    rmSync(`${chunkPath}.tmp.mp4`, { force: true });
    throw err;
  }
  renameSync(`${chunkPath}.tmp.mp4`, chunkPath);
  if (index.chunks.length && (index.size[0] !== got.size[0] || index.size[1] !== got.size[1]))
    throw new Error(`person matte: a new stretch came out ${got.size.join("×")}, the rest ${index.size.join("×")}`);
  index.size = got.size;
  index.chunks.push({ file: chunkName, rate: 30, t: got.t });
  index.ranges = mergeRanges([...index.ranges, ...todo]);
  writeFileSync(`${file}.tmp`, JSON.stringify(index) + "\n");
  renameSync(`${file}.tmp`, file);
  const wall = (Date.now() - t0) / 1000;
  o.log?.(
    `Person matte: ${got.frames} frames in ${wall.toFixed(0)} s (${got.frames ? ((wall * 1000) / got.frames).toFixed(0) : "?"} ms a frame, ` +
      `${got.frames ? ((got.visionSeconds * 1000) / got.frames).toFixed(0) : "?"} in Vision) → ${chunkName}`,
  );
  return file;
}

/** The matte indexes a composition's pictures name (props.mattes, name → index path), read from under publicDir. */
export function loadMattes(composition: Composition, publicDir: string): Record<string, MatteIndex> {
  const out: Record<string, MatteIndex> = {};
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      const mattes = (e.props as { mattes?: Record<string, string> } | undefined)?.mattes;
      for (const p of Object.values(mattes ?? {})) {
        if (p in out) continue;
        const m = readMatteIndex(path.resolve(publicDir, p));
        if (m) out[p] = m;
        else console.warn(`⚠ behind: no matte at ${p}: layers marked behind it are drawn in front`);
      }
    }
  return out;
}
