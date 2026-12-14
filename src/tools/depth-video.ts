// A recording's depth video: how near each part of the picture is on every frame of its cut, white near, measured
// once and kept in the recording's analysis store beside the person matte (docs/layers.md § Depth video). Nothing
// draws it yet; it is made on asking (`motion analyse <project> --depth`) for whatever uses depth on video next.
// The same model, one image at a time, is a photo card's depth=map on Apple silicon (src/tools/depth-map.ts).
//
//   scripts/depth-video.swift                Depth Anything V2 Small, Apple's Core ML build (F16), on the GPU
//   ~/.cache/studio/models/<model>@<rev>/    the model as downloaded (.mlpackage) and compiled once (.mlmodelc)
//   <cache>/analysis/<picture hash>/depth.json      the index: a MatteIndex (src/compositor/matte.ts) named "depth",
//                                                     with the recording's one stretch (DepthIndex)
//   <cache>/analysis/<picture hash>/depth.<n>.mp4   the depth, one file per run, numbered frames as the matte's
//
// Keyed as the matte is, by the picture hash, and made only over the cut's kept stretches (padded as the matte's);
// a later stretch is a new file added to the index and nothing made is made again. The model's output is relative
// (inverse depth), so it is turned to grey by one stretch for the whole recording, measured the first time on frames
// sampled across every kept stretch and kept in the index, so every later piece is on the same scale.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import { mergeRanges, missingRanges, padRanges, videoDurationMs, type Range, type StoreManifest } from "../store";
import type { MatteIndex } from "../compositor/matte";
import { JOIN_MS, PAD_MS } from "./matte";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "depth-video.swift");

/** The Core ML model: Apple's build of Depth Anything V2 Small on Hugging Face, pinned to a revision. */
export const COREML_DEPTH = {
  repo: "apple/coreml-depth-anything-v2-small",
  revision: "cfef6f6f2a70783dedc0bfae40cecbc2052285d3",
  name: "DepthAnythingV2SmallF16",
  files: ["Manifest.json", "Data/com.apple.CoreML/model.mlmodel", "Data/com.apple.CoreML/weights/weight.bin"],
  /** the photo card's cache key names it (src/tools/depth-map.ts), so a Base map is never taken for one of these */
  model: "depth-anything-v2-small-coreml",
};

/** What makes the depth video. A change to the model, the stretch, the smoothing or the encoding is a new version. */
export const DEPTH_ANALYSER = `${COREML_DEPTH.model}/f16@1`;

/** Where the depth model runs: Core ML on Apple silicon, else the Python script (Base, on the CPU). STUDIO_DEPTH
 *  (coreml | python) overrides, as STUDIO_ENCODER does the encoder (src/render/native.ts encoderFor). */
export function depthBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  arch = process.arch,
): "coreml" | "python" {
  const set = env.STUDIO_DEPTH;
  if (set === "coreml" || set === "python") return set;
  return platform === "darwin" && arch === "arm64" ? "coreml" : "python";
}

/** Why the Core ML depth cannot run here, or null. */
export function coremlDepthProblem(platform = process.platform): string | null {
  return platform === "darwin" ? null : "it needs Core ML (macOS)";
}

export class DepthUnavailableError extends Error {
  constructor(why: string) {
    super(`the depth video cannot be made here: ${why}`);
    this.name = "DepthUnavailableError";
  }
}

/** `~/.cache/studio/models/<repo name>@<revision>/` */
export const depthModelDir = (home = os.homedir()): string =>
  path.join(
    home,
    ".cache",
    "studio",
    "models",
    `${COREML_DEPTH.repo.split("/")[1]}@${COREML_DEPTH.revision.slice(0, 12)}`,
  );

/** The file URLs of the model's package on Hugging Face, at the pinned revision. */
export const depthModelUrls = (): { file: string; url: string }[] =>
  COREML_DEPTH.files.map((f) => ({
    file: f,
    url: `https://huggingface.co/${COREML_DEPTH.repo}/resolve/${COREML_DEPTH.revision}/${COREML_DEPTH.name}.mlpackage/${f}`,
  }));

/** The helper, compiled once per version of its source into ~/.cache/studio/bin (as the matte's). */
export function depthBinary(): string {
  const problem = coremlDepthProblem();
  if (problem) throw new DepthUnavailableError(problem);
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `depth-video-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new DepthUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

/**
 * The compiled model (.mlmodelc), made once: the package downloaded from Hugging Face on first use (50 MB, one log
 * line), compiled by the helper, both kept in depthModelDir.
 */
export function ensureDepthModel(log?: (s: string) => void): string {
  const dir = depthModelDir();
  const compiled = path.join(dir, `${COREML_DEPTH.name}.mlmodelc`);
  if (existsSync(compiled)) return compiled;
  const pkg = path.join(dir, `${COREML_DEPTH.name}.mlpackage`);
  if (!existsSync(pkg)) {
    log?.(`Depth model: downloading ${COREML_DEPTH.repo} (${COREML_DEPTH.name}, 50 MB) into ${dir}, once`);
    const tmp = `${pkg}.${process.pid}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    for (const { file, url } of depthModelUrls()) {
      const to = path.join(tmp, file);
      mkdirSync(path.dirname(to), { recursive: true });
      const r = spawnSync("curl", ["-fsSL", "--retry", "2", "-o", to, url], { encoding: "utf-8" });
      if (r.status !== 0) {
        rmSync(tmp, { recursive: true, force: true });
        throw new DepthUnavailableError(
          `downloading ${url} failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).trim()}`,
        );
      }
    }
    if (existsSync(pkg)) rmSync(tmp, { recursive: true, force: true });
    else renameSync(tmp, pkg);
  }
  const tmpC = `${compiled}.${process.pid}.tmp`;
  const r = spawnSync(depthBinary(), ["--compile", pkg, "--out", tmpC], { encoding: "utf-8" });
  if (r.status !== 0) {
    rmSync(tmpC, { recursive: true, force: true });
    throw new DepthUnavailableError(`compiling the model failed: ${r.stderr.trim().slice(0, 400)}`);
  }
  if (existsSync(compiled)) rmSync(tmpC, { recursive: true, force: true });
  else renameSync(tmpC, compiled);
  return compiled;
}

/** A still's depth map by the Core ML model: a grey PNG at the image's size, white near. */
export function coremlDepthStill(image: string, out: string, log?: (s: string) => void): void {
  const model = ensureDepthModel(log);
  execFileSync(depthBinary(), ["--still", image, "--model", model, "--out", out], {
    encoding: "utf-8",
    stdio: ["ignore", "ignore", "pipe"],
  });
}

/** The depth video's index: a matte index (the same frame lookup reads it) with the recording's stretch. */
export interface DepthIndex extends MatteIndex {
  /** the model's output values mapped to black and white, the whole recording's 1st and 99th percentile */
  stretch?: [number, number];
}

/** `<store>/depth.json` */
export const depthIndexFile = (store: string): string => path.join(store, "depth.json");

export function readDepthIndex(file: string): DepthIndex | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as DepthIndex;
  } catch {
    return undefined;
  }
}

/** The index as it stands, or a new empty one (another analyser's or another picture's is replaced). */
export function openDepthIndex(file: string, video: string, hash: string): DepthIndex {
  const old = readDepthIndex(file);
  return old?.analyser === DEPTH_ANALYSER && old.hash === hash
    ? old
    : {
        version: 1,
        analyser: DEPTH_ANALYSER,
        name: "depth",
        video: path.basename(video),
        hash,
        size: [0, 0],
        ranges: [],
        chunks: [],
      };
}

/** What the depth video is made over: every script's kept stretches, padded and joined as the matte's; the whole
 *  recording when no script has recorded a cut of it (an uncut recording is all kept). */
export function depthWants(m: StoreManifest, durationMs = () => (m.src ? videoDurationMs(m.src) : 0)): Range[] {
  const keeps = Object.values(m.keeps).flat();
  if (keeps.length) return padRanges(keeps, PAD_MS, JOIN_MS);
  const d = durationMs();
  return d > 0 ? [[0, d]] : [];
}

export interface DepthRun {
  t: number[];
  size: [number, number];
  stretch: [number, number];
  frames: number;
  seconds: number;
  predictSeconds: number;
  measureSeconds: number;
}

/** Run the helper over `ranges` (ms of the file) of `video` into `out`. Without `stretch`, it measures one over
 *  `sampleMs` (else `ranges`). */
export function runDepthVideo(
  video: string,
  out: string,
  ranges: Range[],
  o: { stretch?: [number, number]; sampleMs?: Range[]; log?: (s: string) => void } = {},
): DepthRun {
  const s = (ms: number) => (ms / 1000).toFixed(3);
  const args = [
    video,
    "--model",
    ensureDepthModel(o.log),
    "--out",
    out,
    ...ranges.flatMap(([a, b]) => ["--range", `${s(a)}-${s(b)}`]),
    ...(o.stretch
      ? ["--stretch", o.stretch.join(",")]
      : (o.sampleMs ?? []).flatMap(([a, b]) => ["--sample", `${s(a)}-${s(b)}`])),
  ];
  const stdout = execFileSync(depthBinary(), args, {
    encoding: "utf-8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const t: number[] = [];
  let summary = {
    done: 0,
    seconds: 0,
    predict_seconds: 0,
    measure_seconds: 0,
    size: [0, 0] as [number, number],
    stretch: [0, 1] as [number, number],
  };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const j = JSON.parse(line) as { t?: number; done?: number };
    if (j.done !== undefined) summary = j as typeof summary;
    else if (j.t !== undefined) t.push(j.t);
  }
  if (t.length !== summary.done) throw new Error(`depth-video: ${t.length} times for ${summary.done} frames`);
  return {
    t,
    size: summary.size,
    stretch: summary.stretch,
    frames: summary.done,
    seconds: summary.seconds,
    predictSeconds: summary.predict_seconds,
    measureSeconds: summary.measure_seconds,
  };
}

/**
 * The recording's depth video, covering `rangesMs` (ms of the recording, padded), made or extended as needed.
 * `sampleMs` is where the stretch is measured the first time (the store's whole cut, depthWants). `readFrom` is a
 * file with the same timestamps that is cheaper to decode (the proxy). `run` stands in for the helper (tests).
 * The index's file, or undefined when there was nothing to make.
 */
export function ensureDepthVideo(
  video: string,
  o: {
    store: string;
    rangesMs: Range[];
    sampleMs?: Range[];
    padMs?: number;
    hash?: string;
    readFrom?: string;
    log?: (s: string) => void;
    run?: typeof runDepthVideo;
  },
): string | undefined {
  const hash = o.hash ?? pictureHash(video);
  const file = depthIndexFile(o.store);
  const index = openDepthIndex(file, video, hash);
  const pad = o.padMs ?? PAD_MS;
  const want = mergeRanges(
    o.rangesMs.map(([a, b]) => [Math.max(0, a - pad), b + pad]),
    JOIN_MS,
  );
  const todo = missingRanges(want, index.ranges);
  if (!todo.length) return existsSync(file) ? file : undefined;
  const secs = todo.reduce((n, [a, b]) => n + (b - a), 0) / 1000;
  o.log?.(`Depth video: ${path.basename(video)}, ${secs.toFixed(0)} s in ${todo.length} stretches (Core ML)`);
  mkdirSync(o.store, { recursive: true });
  const n = index.chunks.length ? Math.max(...index.chunks.map((c) => Number(c.file.split(".").at(-2)) + 1)) : 0;
  const chunkName = `depth.${n}.mp4`;
  const chunkPath = path.join(o.store, chunkName);
  const tmp = `${chunkPath}.tmp.mp4`;
  const t0 = Date.now();
  let got: DepthRun;
  try {
    got = (o.run ?? runDepthVideo)(o.readFrom ?? video, tmp, todo, {
      stretch: index.stretch,
      sampleMs: o.sampleMs ?? want,
      log: o.log,
    });
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  renameSync(tmp, chunkPath);
  if (index.chunks.length && (index.size[0] !== got.size[0] || index.size[1] !== got.size[1]))
    throw new Error(`depth video: a new stretch came out ${got.size.join("×")}, the rest ${index.size.join("×")}`);
  index.size = got.size;
  index.stretch ??= got.stretch;
  index.chunks.push({ file: chunkName, rate: 30, t: got.t });
  index.ranges = mergeRanges([...index.ranges, ...todo]);
  writeFileSync(`${file}.tmp`, JSON.stringify(index) + "\n");
  renameSync(`${file}.tmp`, file);
  const wall = (Date.now() - t0) / 1000;
  o.log?.(
    `Depth video: ${got.frames} frames in ${wall.toFixed(1)} s (${got.frames ? (got.frames / Math.max(wall, 1e-3)).toFixed(0) : "?"} fps, ` +
      `${got.frames ? ((got.predictSeconds * 1000) / got.frames).toFixed(1) : "?"} ms a frame in the model) → ${chunkName}`,
  );
  return file;
}
