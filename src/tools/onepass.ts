// One pass over a recording for both of the analyses that read every frame: the person matte (src/tools/matte.ts) and
// the mouth track (src/tools/mouth.ts). scripts/analyse-onepass.swift decodes each stretch once (AVFoundation: the
// hardware decoder and scaler), runs segmentation and face landmarks on the same frame at once, and writes exactly
// what person-matte.swift and mouth-track.swift write. On the 33 s 4K kubecon-promo take: about 10 s and a third of
// the CPU, against 17 + 4 s for the two separate passes (docs/layers.md § One pass).
//
// Where it runs (analysisMode): on Apple silicon, or wherever STUDIO_ANALYSIS asks for it.
//   - The matte alone (the background worker, a render's needs, a final render's .accurate): matteChunk, the one
//     pass with no landmarks, about twice person-matte.swift's speed.
//   - A recording with teeth whitening: compile makes its mouth track (landmarks alone through the one pass, so a
//     track is all one kind); when it is a camera, whose matte the worker would make over the same kept stretches
//     next, both now, from one decode, under the analysis lock. When the lock is busy or the matte covers the
//     stretches already, the landmarks alone.
// Elsewhere, under STUDIO_ANALYSIS=separate, for a file the one pass cannot read as ffmpeg does (an edit list that
// trims into a frame, a rotated picture), or on any failure: person-matte.swift and mouth-track.swift as before. A file
// it cannot read is noted in the store (onepass-unsupported.json) and not tried again until it changes.
//
// Caches. The mouth track's landmarks come from a 1920-wide frame scaled by VideoToolbox instead of a 960-wide one
// scaled by ffmpeg: a few px apart at 4K, so the track is ANALYSER_ONEPASS and one made by the other is replaced, not
// extended. The matte keeps its analyser (matteAnalyser): the masks differ from person-matte's by under 1/255 on
// average, only at the edges, and the median and noise check are the same, so chunks from either sit in one index.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import { openStore, storeDir, videoDurationMs, writeJsonAtomic, type Range } from "../store";
import { releaseAnalysisLock, tryAnalysisLock } from "./analysis-worker";
import { visionCompute } from "./matte-check";
import { ensureMatte, MatteUnavailableError, parseMatteRun, runMatte, type MatteQuality, type MatteRun } from "./matte";
import { ANALYSER_ONEPASS, ensureMouthTrack, mouthSamples, trackMouth, type MouthRun } from "./mouth";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "analyse-onepass.swift");

export type AnalysisMode = "onepass" | "separate";

/**
 * Which helpers make a recording's matte and mouth track: the one pass on Apple silicon (its hardware decoder and
 * Neural Engine make it pay), the separate ones elsewhere. STUDIO_ANALYSIS=onepass or =separate says which; it may
 * sit beside `off` (no background worker), as `off,separate`.
 */
export function analysisMode(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  arch = process.arch,
): AnalysisMode {
  const words = (env.STUDIO_ANALYSIS ?? "").split(",").map((w) => w.trim());
  if (words.includes("separate")) return "separate";
  if (words.includes("onepass")) return "onepass";
  return platform === "darwin" && arch === "arm64" ? "onepass" : "separate";
}

/** The matte's encoder in the one pass: VideoToolbox on Apple silicon (a tenth of the edge difference the decode
 *  already makes, and a third of x264's CPU), x264 when STUDIO_MATTE_ENCODER=x264. */
export const onepassEncoder = (env: NodeJS.ProcessEnv = process.env): "vt" | "x264" =>
  env.STUDIO_MATTE_ENCODER === "x264" ? "x264" : "vt";

/** The source is one the one pass cannot read as ffmpeg does (its exit 3): use the separate helpers. */
export class OnepassUnsupportedError extends Error {
  constructor(why: string) {
    super(why);
    this.name = "OnepassUnsupportedError";
  }
}

/** The helper, compiled once per version of its source into ~/.cache/studio/bin. Needs macOS and swiftc. */
export function onepassBinary(): string {
  if (process.platform !== "darwin") throw new MatteUnavailableError("it needs Apple Vision (macOS)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `analyse-onepass-${tag}`);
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

const secs = (rs: Range[], flag: string) =>
  rs.flatMap(([a, b]) => [flag, `${(a / 1000).toFixed(3)}-${(b / 1000).toFixed(3)}`]);

/** The helper's arguments: the matte over `matte.ranges` into `matte.out`, the landmarks over `mouth` into
 *  `mouthOut` (ms of the file). */
export function onepassArgs(
  video: string,
  o: {
    matte?: {
      ranges: Range[];
      out: string;
      quality: MatteQuality;
      compute: "default" | "safe";
      encoder: "vt" | "x264";
    };
    mouth?: Range[];
    mouthOut?: string;
  },
): string[] {
  const args = [video];
  if (o.matte?.ranges.length)
    args.push(
      ...secs(o.matte.ranges, "--matte"),
      "--out",
      o.matte.out,
      "--quality",
      o.matte.quality,
      "--compute",
      o.matte.compute,
      "--encoder",
      o.matte.encoder,
    );
  if (o.mouth?.length && o.mouthOut) args.push(...secs(o.mouth, "--mouth"), "--mouth-out", o.mouthOut);
  return args;
}

/** Run the helper: the matte's run (as runMatte gives it) when asked for, the mouth's samples (as trackMouth). */
export function runOnepass(
  video: string,
  o: {
    matte?: { ranges: Range[]; out: string; quality: MatteQuality; compute?: "default" | "safe" };
    mouth?: Range[];
    log?: (s: string) => void;
    name?: string;
  },
): { matte?: MatteRun; mouth?: MouthRun } {
  const mouthOut = o.mouth?.length
    ? path.join(os.tmpdir(), `studio-mouth-${process.pid}-${Date.now()}.jsonl`)
    : undefined;
  const matte = o.matte && { ...o.matte, compute: o.matte.compute ?? visionCompute(), encoder: onepassEncoder() };
  let stdout: string;
  try {
    stdout = execFileSync(onepassBinary(), onepassArgs(video, { matte, mouth: o.mouth, mouthOut }), {
      encoding: "utf-8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (mouthOut) rmSync(mouthOut, { force: true });
    const e = err as { status?: number; stderr?: string };
    const why = (e.stderr ?? "")
      .split("\n")
      .filter((l) => l.startsWith("analyse-onepass:"))
      .join(" ");
    if (e.status === 3) throw new OnepassUnsupportedError(why.replace(/^analyse-onepass: unsupported: /, ""));
    throw new Error(why || (err as Error).message.split("\n")[0]);
  }
  const what = `Person matte of ${o.name ?? path.basename(video)}`;
  const run = parseMatteRun(stdout, what, o.log);
  const summary = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
    seconds: number;
    mouth?: { done: number; vision_seconds: number };
  };
  let mouth: MouthRun | undefined;
  if (mouthOut) {
    const lines = readFileSync(mouthOut, "utf-8");
    rmSync(mouthOut, { force: true });
    mouth = {
      samples: mouthSamples(lines),
      frames: summary.mouth?.done ?? 0,
      seconds: summary.seconds,
      visionSeconds: summary.mouth?.vision_seconds ?? 0,
    };
  }
  return { matte: o.matte ? run : undefined, mouth };
}

/**
 * The recording's mouth track (as ensureMouthTrack), and with it, when `matte` is given (a camera: its matte is made
 * over every kept stretch anyway), the person matte over the same stretches where it is missing, from one decode.
 * `separate` mode, or any reason the one pass cannot run, is ensureMouthTrack as before. Returns the track's file.
 */
export function ensureMouthAndMatte(
  video: string,
  o: {
    analysisDir: string;
    readFrom?: string;
    keepsMs?: [number, number][];
    log?: (s: string) => void;
    /** the matte's level (matteQualityFor(false)), when the recording's matte is wanted over its keeps */
    matte?: { quality: MatteQuality };
    env?: NodeJS.ProcessEnv;
    /** the recording's picture hash, when the caller has it */
    hash?: string;
    /** the helpers, for tests: runOnepass and trackMouth unless given */
    helpers?: { onepass?: typeof runOnepass; trackMouth?: typeof trackMouth };
  },
): string {
  const hash = o.hash ?? pictureHash(video);
  const track = o.helpers?.trackMouth ?? trackMouth;
  const onepass = o.helpers?.onepass ?? runOnepass;
  const separate = () => ensureMouthTrack(video, { ...o, hash, run: (rs) => track(o.readFrom ?? video, rs) });
  if (analysisMode(o.env) === "separate") return separate();
  const readFrom = o.readFrom ?? video;
  const name = path.basename(video);
  const log = o.log;
  // a file the one pass said it cannot read stays with the separate helpers (else each compile would make its
  // track again, one helper's after the other's), until the file read changes
  const store = storeDir(o.analysisDir, hash);
  if (markedUnsupported(store, readFrom)) return separate();
  const mouthOnly = (rs: Range[]) => onepass(readFrom, { mouth: rs, name, log }).mouth!;
  try {
    return ensureMouthTrack(video, {
      ...o,
      hash,
      analyser: ANALYSER_ONEPASS,
      run: (todo) => {
        // the whole file: its length (a second over, for a last frame past the reported duration)
        const rs: Range[] = todo ?? [[0, videoDurationMs(readFrom) + 1000]];
        if (!o.matte) return mouthOnly(rs);
        const lock = tryAnalysisLock();
        if (!lock) {
          log?.(`One pass: the analysis lock is busy, so ${name}'s matte is left to the background worker`);
          return mouthOnly(rs);
        }
        let mouth: MouthRun | undefined;
        try {
          ensureMatte(video, {
            store: openStore(o.analysisDir, video, hash),
            hash,
            rangesMs: rs,
            padMs: 0,
            quality: o.matte.quality,
            readFrom: o.readFrom,
            log,
            run: (matteTodo, out, compute) => {
              log?.(`One pass: ${name}'s person matte and mouth track from one decode`);
              const got = onepass(readFrom, {
                matte: { ranges: matteTodo, out, quality: o.matte!.quality, compute },
                mouth: rs,
                name,
                log,
              });
              mouth = got.mouth;
              return got.matte!;
            },
          });
        } finally {
          if (lock === "taken") releaseAnalysisLock();
        }
        // the matte already covered these stretches: the landmarks alone
        return mouth ?? mouthOnly(rs);
      },
    });
  } catch (err) {
    const why = err instanceof OnepassUnsupportedError ? err.message : (err as Error).message.split("\n")[0];
    log?.(`One pass: ${name}: ${why}; the separate helpers instead`);
    if (err instanceof OnepassUnsupportedError) markUnsupported(store, readFrom, why);
    return separate();
  }
}

/** The file read, as the store's marker names it: a new file, or the same one changed, is tried again. */
const fileKey = (file: string) => {
  const st = statSync(file, { throwIfNoEntry: false });
  return `${path.resolve(file)}:${st?.size}:${st?.mtimeMs}`;
};
const markerFile = (store: string) => path.join(store, "onepass-unsupported.json");

/** The one pass said it cannot read `file` (OnepassUnsupportedError), and the file has not changed since. */
export function markedUnsupported(store: string, file: string): boolean {
  try {
    const m = JSON.parse(readFileSync(markerFile(store), "utf-8")) as { key?: string };
    return m.key === fileKey(file);
  } catch {
    return false;
  }
}

function markUnsupported(store: string, file: string, why: string): void {
  mkdirSync(store, { recursive: true });
  writeJsonAtomic(markerFile(store), { key: fileKey(file), why });
}

/**
 * The matte alone (what ensureMatte makes a chunk with, for the worker and for a render's needs): the one pass, which
 * decodes in hardware and encodes with VideoToolbox, where analysisMode says so; person-matte.swift elsewhere, for a
 * file the one pass cannot read (noted in the store, as for the mouth track), or when the one pass fails.
 */
export function matteChunk(
  readFrom: string,
  todo: Range[],
  out: string,
  quality: MatteQuality,
  o: {
    store: string;
    compute?: "default" | "safe";
    log?: (s: string) => void;
    name?: string;
    env?: NodeJS.ProcessEnv;
    helpers?: { onepass?: typeof runOnepass; runMatte?: typeof runMatte };
  },
): MatteRun {
  const separate = () =>
    (o.helpers?.runMatte ?? runMatte)(readFrom, out, todo, quality, { compute: o.compute, log: o.log, name: o.name });
  if (analysisMode(o.env) === "separate" || markedUnsupported(o.store, readFrom)) return separate();
  try {
    const got = (o.helpers?.onepass ?? runOnepass)(readFrom, {
      matte: { ranges: todo, out, quality, compute: o.compute },
      log: o.log,
      name: o.name,
    });
    return got.matte!;
  } catch (err) {
    if (err instanceof MatteUnavailableError) throw err;
    const why = err instanceof OnepassUnsupportedError ? err.message : (err as Error).message.split("\n")[0];
    o.log?.(`One pass: ${o.name ?? path.basename(readFrom)}: ${why}; person-matte.swift instead`);
    if (err instanceof OnepassUnsupportedError) markUnsupported(o.store, readFrom, why);
    rmSync(out, { force: true });
    return separate();
  }
}
