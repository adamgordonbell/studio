// A recording's person matte: where the person is on each frame, measured once and kept as an analysis sidecar, so
// any layer can sit behind the person and the native renderer cuts the person out at composite time
// (docs/layers.md). Nothing is baked into a picture file.
//
//   src/tools/helpers/person-matte.swift   Apple Vision person segmentation per frame, grey H.264 out; on Apple silicon
//                                src/tools/helpers/analyse-onepass.swift makes the same (src/tools/onepass.ts matteChunk)
//   <cache>/analysis/<picture hash>/person.<quality>.json      the index (src/compositor/matte.ts MatteIndex), in the
//                                                               recording's analysis store (src/store.ts)
//   <cache>/analysis/<picture hash>/person.<quality>.<n>.mp4   the matte, one file per analysis run
//
// Compile makes Vision's .balanced (a 512×384 mask, about a third of .accurate's time), and everything draws it. A
// full-quality native render makes .accurate (2016×1512) over the same stretches first only when asked
// (STUDIO_MATTE_FINAL=accurate). Whatever reads mattes takes the best level made (loadMattes).
//
// Keyed by the recording's picture hash, as the mouth track is: a remux keeps it, a new picture is a new matte. A
// camera's matte is made for every kept range of its cut, in the background (src/tools/analysis-worker.ts); any
// recording's, in the foreground, for the stretches a command that writes frames draws through it. A later stretch
// is analysed into a new file and added to the index, and nothing already made is re-encoded.
//
// Some GPUs make Vision return noise (src/tools/matte-check.ts): the analyser checks every frame and finishes the run
// on the CPU when it sees it; each chunk is checked again here once (a few frames), and a chunk of noise (one made
// before the check) is dropped from the index and made again.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { pictureHash } from "../lib/cache";
import { createJsonAtomic, writeJsonAtomic } from "../lib/atomic";
import { mergeRanges, missingRanges, padRanges, type Range } from "../lib/ranges";
import { swiftHelper } from "../lib/swift-helper";
import { releaseAnalysisLock, tryAnalysisLock, withAnalysisLock } from "./analysis-worker";
import { matteChunk } from "./onepass";
import { gpuGaveNoise, isNoise, MATTE_CHECK, matteFileRegions, visionCompute } from "./matte-check";
import type { MatteIndex } from "../compositor/matte";
import type { Composition } from "../types/composition";

export type MatteQuality = "fast" | "balanced" | "accurate";
/** Best first. */
export const MATTE_QUALITIES: readonly MatteQuality[] = ["accurate", "balanced", "fast"];
/** What makes the matte. A change to the model, the smoothing or the encoding gets a new version. */
// @2: the matte kept to the person (gate() in both helpers: what is detached from them goes).
export const matteAnalyser = (q: MatteQuality) => `apple-vision-person/${q}@2`;

/**
 * The level a compile (`final` false) or a full-quality render (`final` true) makes: `.accurate` on Apple silicon
 * (Vision on the Neural Engine, about 31 ms a frame), `.balanced` elsewhere (on an Intel Mac `.accurate` is about 3×
 * slower). STUDIO_MATTE=<level> sets compile's level, and a final render's when STUDIO_MATTE_FINAL is not set; a
 * final render makes STUDIO_MATTE_FINAL's level first when it is.
 */
export function matteQualityFor(
  final: boolean,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  arch: string = process.arch,
): MatteQuality {
  const level = (v: string | undefined) => (v === "fast" || v === "balanced" || v === "accurate" ? v : undefined);
  const byDefault: MatteQuality = platform === "darwin" && arch === "arm64" ? "accurate" : "balanced";
  return (final ? level(env.STUDIO_MATTE_FINAL) : undefined) ?? level(env.STUDIO_MATTE) ?? byDefault;
}
/** Ms analysed either side of each stretch asked for. */
export const PAD_MS = 500;
/** Stretches closer than this are analysed as one (a new ffmpeg seek costs more than the frames between). */
export const JOIN_MS = 2000;

export class MatteUnavailableError extends Error {
  constructor(why: string) {
    super(`the person matte cannot be made here: ${why}`);
    this.name = "MatteUnavailableError";
  }
}

/** `<store>/<name>.<quality>.json`, in the recording's analysis store (src/store.ts storeDir) */
export const matteIndexFile = (store: string, quality: MatteQuality, name = "person") =>
  path.join(store, `${name}.${quality}.json`);

/** The same matte's index at another level: `…/person.balanced.json` → `…/person.accurate.json`. */
export const atQuality = (indexPath: string, q: MatteQuality) =>
  indexPath.replace(/\.(fast|balanced|accurate)\.json$/, `.${q}.json`);

/** The analyser, compiled once per version of its source into ~/.cache/studio/bin. Needs macOS (Vision) and swiftc. */
export function matteBinary(): string {
  if (process.platform !== "darwin") throw new MatteUnavailableError("it needs Apple Vision (macOS)");
  return swiftHelper("person-matte", MatteUnavailableError);
}

export function readMatteIndex(file: string): MatteIndex | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as MatteIndex;
  } catch {
    return undefined;
  }
}

export interface MatteRun {
  t: number[];
  size: [number, number];
  frames: number;
  seconds: number;
  visionSeconds: number;
  /** "default", or the safe device it ran on ("cpu") */
  device: string;
  /** frames that were noise even on the safe device */
  noisy: number;
}

/**
 * Run the analyser over `ranges` (ms of the file) of `video` into `out`: each matte frame's time, and its timing.
 * On the safe device when the GPU is known to give noise (visionCompute) or `compute` says so; when the GPU gives
 * noise during the run, the analyser finishes on the safe device and this says so once (gpuGaveNoise).
 */
export function runMatte(
  video: string,
  out: string,
  ranges: [number, number][],
  quality: MatteQuality,
  o: { compute?: "default" | "safe"; log?: (s: string) => void; name?: string } = {},
): MatteRun {
  const args = [
    video,
    "--out",
    out,
    "--quality",
    quality,
    "--compute",
    o.compute ?? visionCompute(),
    ...ranges.flatMap(([a, b]) => ["--range", `${(a / 1000).toFixed(3)}-${(b / 1000).toFixed(3)}`]),
  ];
  const stdout = execFileSync(matteBinary(), args, {
    encoding: "utf-8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return parseMatteRun(stdout, `Person matte of ${o.name ?? path.basename(video)}`, o.log);
}

/**
 * The matte helper's stdout (person-matte.swift's contract, which analyse-onepass.swift keeps): a {"t"} line per
 * frame, then the summary. Says once when the GPU gave noise and the run finished on the safe device.
 */
export function parseMatteRun(stdout: string, what: string, log?: (s: string) => void): MatteRun {
  const t: number[] = [];
  let summary = {
    done: 0,
    seconds: 0,
    vision_seconds: 0,
    size: [0, 0] as [number, number],
    device: "default",
    fallback: false,
    noisy: 0,
  };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const j = JSON.parse(line) as { t?: number; done?: number };
    if (j.done !== undefined) summary = j as typeof summary;
    else if (j.t !== undefined) t.push(j.t);
  }
  if (t.length !== summary.done) throw new Error(`${what}: ${t.length} times for ${summary.done} frames`);
  if (summary.fallback) gpuGaveNoise(what, summary.device, log);
  return {
    t,
    size: summary.size,
    frames: summary.done,
    seconds: summary.seconds,
    visionSeconds: summary.vision_seconds,
    device: summary.device ?? "default",
    noisy: summary.noisy ?? 0,
  };
}

/** The stretches of the recording a chunk's frames cover (ms), each widened by a gap, so taking them out of the
 *  index's ranges leaves no sliver at either end. */
export function chunkStretches(t: number[], gapMs = 100): [number, number][] {
  const out: [number, number][] = [];
  for (const x of t) {
    const last = out.at(-1);
    if (last && x - last[1] <= gapMs) last[1] = x;
    else out.push([x, x]);
  }
  return out.map(([a, b]) => [a - gapMs, b + gapMs]);
}

/**
 * Check the index's chunks not yet checked (MATTE_CHECK): a chunk of noise is dropped, its file deleted and its
 * stretches taken out of the index's ranges, so they are made again. Whether the index changed.
 */
export function checkChunks(index: MatteIndex, store: string, log?: (s: string) => void): boolean {
  let changed = false;
  for (const c of [...index.chunks]) {
    if (c.checked === MATTE_CHECK) continue;
    const file = path.join(store, c.file);
    if (!existsSync(file)) continue;
    changed = true;
    if (!isNoise(matteFileRegions(file, c.t.length, c.rate))) {
      c.checked = MATTE_CHECK;
      continue;
    }
    (log ?? console.warn)(
      `⚠ Person matte: ${c.file} is noise (a GPU that gave noise made it): dropped, and made again`,
    );
    index.chunks.splice(index.chunks.indexOf(c), 1);
    index.ranges = missingRanges(index.ranges, chunkStretches(c.t));
    rmSync(file, { force: true });
  }
  return changed;
}

/** A matte index as it stands, or a new empty one (another analyser's or another picture's is replaced). */
function openIndex(file: string, video: string, hash: string, q: MatteQuality): MatteIndex {
  const old = readMatteIndex(file);
  return old?.analyser === matteAnalyser(q) && old.hash === hash
    ? old
    : {
        version: 1,
        analyser: matteAnalyser(q),
        quality: q,
        name: "person",
        video: path.basename(video),
        hash,
        size: [0, 0],
        ranges: [],
        chunks: [],
      };
}

/**
 * The index a composition names for the recording's person matte, without making any of it: an empty index is
 * written when there is none, so a preview can draw at once (the plain picture where nothing is made yet) and pick
 * the matte up as the background worker fills it in. The index's file.
 *
 * An index is changed only under the analysis lock, as ensureMatte's callers hold it: a worker adds its stretches to
 * the index it read, and a write from outside would lose them. The worker holds the lock for about a minute and a
 * compile never waits for it, so while it is busy an index that exists is left as it is (the paths are for a final
 * render's finalMattes, whose compile has the lock), and a missing one is only created.
 */
export function matteIndexFor(
  video: string,
  o: { store: string; hash: string; quality: MatteQuality; publicSrc?: string; publicReadFrom?: string },
): string {
  const file = matteIndexFile(o.store, o.quality);
  /** the index as it should be, or undefined when the file already is */
  const wanted = (): MatteIndex | undefined => {
    const index = openIndex(file, video, o.hash, o.quality);
    const before = JSON.stringify(index);
    if (o.publicSrc) index.src = o.publicSrc;
    if (o.publicReadFrom) index.readFrom = o.publicReadFrom;
    return !existsSync(file) || JSON.stringify(index) !== before ? index : undefined;
  };
  const first = wanted();
  if (!first) return file;
  mkdirSync(o.store, { recursive: true });
  const lock = tryAnalysisLock();
  if (!lock) {
    createJsonAtomic(file, first);
    return file;
  }
  try {
    // read again: the worker may have written between the first look and the lock
    const index = wanted();
    if (index) writeJsonAtomic(file, index);
  } finally {
    if (lock === "taken") releaseAnalysisLock();
  }
  return file;
}

/** The stretches (ms of the recording) the matte index at `file` has made. */
export const matteRangesIn = (file: string): Range[] => readMatteIndex(file)?.ranges ?? [];

/**
 * The recording's person matte, covering `rangesMs` (ms of the recording, padded), made or extended as needed. The
 * caller holds the analysis lock: the chunk's name and the index are this process's alone while it works.
 * `readFrom` is the file the matte is measured on (the recording's proxy, when there is one: same timestamps).
 * Returns the index's file, or undefined when there was nothing to analyse.
 */
export function ensureMatte(
  video: string,
  o: {
    /** the recording's analysis store (src/store.ts openStore) */
    store: string;
    rangesMs: [number, number][];
    quality: MatteQuality;
    /** ms analysed either side of each stretch (PAD_MS) */
    padMs?: number;
    /** the recording's picture hash, when the caller has it */
    hash?: string;
    readFrom?: string;
    /** the public paths the index keeps (MatteIndex.src, readFrom) */
    publicSrc?: string;
    publicReadFrom?: string;
    log?: (s: string) => void;
    /** what makes the chunk: matteChunk (the one pass on Apple silicon, else person-matte.swift) unless given;
     *  ensureMouthAndMatte gives the one pass with the mouth track's landmarks from the same frames */
    run?: (todo: [number, number][], out: string, compute?: "default" | "safe") => MatteRun;
  },
): string | undefined {
  const hash = o.hash ?? pictureHash(video);
  const q = o.quality;
  const file = matteIndexFile(o.store, q);
  const index = openIndex(file, video, hash, q);
  if (o.publicSrc) index.src = o.publicSrc;
  if (o.publicReadFrom) index.readFrom = o.publicReadFrom;
  const writeIndex = () => {
    writeJsonAtomic(file, index);
  };
  if (checkChunks(index, o.store, o.log) && existsSync(file)) writeIndex();
  const want = padRanges(o.rangesMs, o.padMs ?? PAD_MS, JOIN_MS);
  if (!want.length) return existsSync(file) ? file : undefined;
  const todo = missingRanges(want, index.ranges);
  if (!todo.length) return file;
  const secs = todo.reduce((n, [a, b]) => n + (b - a), 0) / 1000;
  o.log?.(
    `Person matte: ${path.basename(video)}, ${secs.toFixed(0)} s in ${todo.length} stretches (Apple Vision, .${q})`,
  );
  mkdirSync(o.store, { recursive: true });
  const n = index.chunks.length ? Math.max(...index.chunks.map((c) => Number(c.file.split(".").at(-2)) + 1)) : 0;
  const chunkName = `person.${q}.${n}.mp4`;
  const chunkPath = path.join(o.store, chunkName);
  const t0 = Date.now();
  const tmp = `${chunkPath}.tmp.mp4`;
  let got: MatteRun;
  const name = path.basename(video);
  const run =
    o.run ??
    ((rs: [number, number][], out: string, compute?: "default" | "safe") =>
      matteChunk(o.readFrom ?? video, rs, out, q, { store: o.store, compute, log: o.log, name }));
  try {
    got = run(todo, tmp);
    // the analyser checks every frame; this is the same check on what was written, as on any chunk
    if (got.device === "default" && isNoise(matteFileRegions(tmp, got.frames))) {
      got = run(todo, tmp, "safe");
      gpuGaveNoise(`Person matte of ${name}`, got.device, o.log);
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  if (got.noisy)
    (o.log ?? console.warn)(
      `⚠ Person matte of ${path.basename(video)}: ${got.noisy} of ${got.frames} frames look like noise even on ${got.device}`,
    );
  renameSync(tmp, chunkPath);
  if (index.chunks.length && (index.size[0] !== got.size[0] || index.size[1] !== got.size[1]))
    throw new Error(`person matte: a new stretch came out ${got.size.join("×")}, the rest ${index.size.join("×")}`);
  index.size = got.size;
  index.chunks.push({ file: chunkName, rate: 30, t: got.t, checked: MATTE_CHECK });
  index.ranges = mergeRanges([...index.ranges, ...todo]);
  writeIndex();
  const wall = (Date.now() - t0) / 1000;
  o.log?.(
    `Person matte: ${got.frames} frames in ${wall.toFixed(0)} s (${got.frames ? ((wall * 1000) / got.frames).toFixed(0) : "?"} ms a frame, ` +
      `${got.frames ? ((got.visionSeconds * 1000) / got.frames).toFixed(0) : "?"} in Vision) → ${chunkName}`,
  );
  return file;
}

/** The matte indexes a composition's pictures name (props.mattes, name → index path), read from under publicDir.
 *  Each is the best level made that covers what the named one does (MATTE_QUALITIES), so a still after a final
 *  render draws the .accurate matte; the key stays the path named. */
export function loadMattes(composition: Composition, publicDir: string): Record<string, MatteIndex> {
  const out: Record<string, MatteIndex> = {};
  for (const p of mattePaths(composition)) {
    const named = readMatteIndex(path.resolve(publicDir, p));
    if (!named) {
      console.warn(`⚠ behind: no matte at ${p}: layers marked behind it are drawn in front`);
      continue;
    }
    for (const q of MATTE_QUALITIES) {
      const m = q === named.quality ? named : readMatteIndex(path.resolve(publicDir, atQuality(p, q)));
      if (m && !missingRanges(named.ranges, m.ranges).length) {
        out[p] = m;
        break;
      }
    }
    out[p] ??= named;
  }
  return out;
}

/** The matte index paths a composition's pictures name. */
function mattePaths(composition: Composition): string[] {
  const out = new Set<string>();
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      const mattes = (e.props as { mattes?: Record<string, string> } | undefined)?.mattes;
      for (const p of Object.values(mattes ?? {})) out.add(p);
    }
  return [...out];
}

/**
 * Before a full-quality render: each matte the composition names, made again at the final level
 * (matteQualityFor(true): .accurate when asked for) over the stretches the named one covers; nothing by default. Cached as any matte is, so only the
 * first final render after a change pays for it. A matte that cannot be made there is drawn at the level it has.
 */
export function finalMattes(composition: Composition, publicDir: string, log?: (s: string) => void): void {
  const q = matteQualityFor(true);
  for (const p of mattePaths(composition)) {
    const abs = path.resolve(publicDir, p);
    const named = readMatteIndex(abs);
    if (!named?.src || named.quality === q) continue;
    const video = path.resolve(publicDir, named.src);
    if (!existsSync(video)) continue;
    const readFrom = named.readFrom ? path.resolve(publicDir, named.readFrom) : undefined;
    try {
      withAnalysisLock(() => {
        ensureMatte(video, {
          store: path.dirname(abs),
          rangesMs: named.ranges,
          padMs: 0,
          quality: q,
          readFrom: readFrom && existsSync(readFrom) ? readFrom : undefined,
          publicSrc: named.src,
          publicReadFrom: named.readFrom,
          log,
        });
      }, log);
    } catch (err) {
      if (!(err instanceof MatteUnavailableError)) throw err;
      log?.(`Behind: ${named.video} keeps its .${named.quality ?? "?"} matte: ${err.message}`);
    }
  }
}
