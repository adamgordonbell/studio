// Face positions in the recording's analysis store (src/store.ts): every sample made of the recording, with the
// ranges sampled, shared by every script that cuts it. Compile asks for the ranges its cut keeps (padded); only the
// ranges no script asked for before are detected (scripts/generate-face-bounds.py samples a fixed frame grid, so a
// sample is the same whichever cut asked for it). The planner reads all of them: samples outside a cut are dropped
// when they are mapped through it (faceSamplesToOutputTime in src/pipeline.ts).
//
// What a re-render needs is in the project, not the cache (src/sidecars.ts): the store's samples are kept beside the
// recording as one `<video>.faces.json`, for the whole recording, whichever scripts cut it. Before the store, a cut's
// positions were the script's own (`<video>.<script>.faces.json`, keyed by the picture and the cut); those, the old
// whole-file sidecar, the global face cache and a script cache's face-bounds file are read into the store once, so
// nothing already detected is detected again.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "./lib/atomic";
import { cacheGet } from "./lib/cache";
import { mergeRanges, missingRanges, padRanges, rangesMs, type Range } from "./lib/ranges";
import { openStore } from "./store";

export interface FaceSampleJson {
  timeMs: number;
  faces: unknown[];
}
/** The face-bounds file's data, as scripts/generate-face-bounds.py writes it. */
export interface FaceData {
  sampleIntervalMs: number;
  samples: FaceSampleJson[];
}
interface StoreFaces {
  /** the ranges sampled, ms of the recording */
  ranges: Range[];
  data: FaceData;
}

/** Seconds of padding either side of a keep, as generate-face-bounds.py pads a cut. */
export const FACE_PAD_MS = 2000;
/** A missing stretch shorter than this is the edge of a range sampled before, rounded to frames: not detected. */
const SLIVER_MS = 1000;

/** The ranges a set of samples covers: runs whose gaps are under three sample intervals, each widened by one. */
export function coverageOf(samples: FaceSampleJson[], intervalMs: number): Range[] {
  const out: Range[] = [];
  for (const s of samples) {
    const last = out.at(-1);
    if (last && s.timeMs - last[1] <= 3 * intervalMs) last[1] = s.timeMs;
    else out.push([s.timeMs, s.timeMs]);
  }
  return out.map(([a, b]) => [Math.max(0, a - intervalMs), b + intervalMs]);
}

/** Two sample lists as one, by time: where both have a time, `a`'s sample is kept. */
export function unionSamples(a: FaceSampleJson[], b: FaceSampleJson[]): FaceSampleJson[] {
  const seen = new Set(a.map((s) => s.timeMs));
  return [...a, ...b.filter((s) => !seen.has(s.timeMs))].sort((x, y) => x.timeMs - y.timeMs);
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
};

/** The cache key a cut's positions had before the store: the picture hash and the cut's text. */
export const cutHash = (picHash: string, msm: string): string =>
  createHash("sha256").update(picHash).update(msm).digest("hex").slice(0, 32) + "-cut";

/** The keep ranges of an .edits.msm (`a-b` in ms, one a line). */
export function msmKeeps(text: string): Range[] {
  const out: Range[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.split("#")[0].trim();
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(line);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

/**
 * Face positions found before the store, for this picture: each with the ranges it covers. `whole` is the
 * recording's length, for a source that covers all of it.
 */
function legacyFaces(o: {
  video: string;
  hash: string;
  whole: Range;
  edits?: string;
  oldCache?: { file: string; hashFile: string };
}): StoreFaces[] {
  const out: StoreFaces[] = [];
  const cut = o.edits && existsSync(o.edits) ? cutHash(o.hash, readFileSync(o.edits, "utf-8")) : undefined;
  const add = (data: FaceData | undefined, ranges?: Range[]) => {
    if (data?.samples?.length)
      out.push({ data, ranges: ranges ?? coverageOf(data.samples, data.sampleIntervalMs || 200) });
  };
  const dir = path.dirname(o.video);
  const stem = path.basename(o.video, path.extname(o.video));
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.startsWith(`${stem}.`) && f.endsWith(".faces.json"));
  } catch {
    // no folder: nothing kept
  }
  for (const n of names) {
    const side = readJson(path.join(dir, n)) as { hash?: string; data?: FaceData & { ranges?: Range[] } } | undefined;
    if (!side?.data) continue;
    if (side.hash === o.hash) add(side.data, side.data.ranges ?? [o.whole]);
    else if (cut && side.hash === cut) add(side.data);
  }
  const cached = cacheGet("faces", `pic-${o.hash}.json`);
  if (cached) add(readJson(cached) as FaceData | undefined, [o.whole]);
  if (cut) {
    const c = cacheGet("faces", `pic-${cut}.json`);
    if (c) add(readJson(c) as FaceData | undefined);
  }
  if (o.oldCache && existsSync(o.oldCache.file)) {
    const h = existsSync(o.oldCache.hashFile) ? readFileSync(o.oldCache.hashFile, "utf-8").trim() : "";
    if (h === o.hash) add(readJson(o.oldCache.file) as FaceData | undefined, [o.whole]);
    else if (cut && h === cut) add(readJson(o.oldCache.file) as FaceData | undefined);
  }
  return out;
}

/** Run the detector over `ranges` of the video (ms), through an .edits.msm of them with no padding. */
function detect(video: string, ranges: Range[], python: string, repoRoot: string): FaceData {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "studio-faces-"));
  try {
    const msm = path.join(tmp, "want.edits.msm");
    writeFileSync(msm, ranges.map(([a, b]) => `${Math.round(a)}-${Math.round(b)}`).join("\n") + "\n");
    execFileSync(
      python,
      [
        "scripts/generate-face-bounds.py",
        video,
        "--output",
        "faces.json",
        "--out-dir",
        tmp,
        "--keep",
        msm,
        "--pad",
        "0",
      ],
      { stdio: "inherit", cwd: repoRoot },
    );
    return JSON.parse(readFileSync(path.join(tmp, "faces.json"), "utf-8")) as FaceData;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The recording's face positions, covering `want` (ms of the recording; its keeps, padded by FACE_PAD_MS), from its
 * store, detecting only what no script asked for before. Returns every sample the store holds, and whether any were
 * detected now.
 */
export function ensureStoreFaces(
  video: string,
  o: {
    analysisDir: string;
    hash: string;
    /** the recording's length, ms */
    durationMs: number;
    /** the ranges wanted; undefined: all of the recording */
    keeps?: Range[];
    /** the script's .edits.msm, to recognise its positions kept before the store */
    edits?: string;
    /** the script cache's face-bounds file and its hash file, from before the store */
    oldCache?: { file: string; hashFile: string };
    /** the detector (the Python venv's interpreter, and where scripts/ is) */
    python: () => string;
    repoRoot: string;
    /** detect over these ranges another way (tests) */
    detector?: (ranges: Range[]) => FaceData;
    log?: (s: string) => void;
  },
): { data: FaceData; ranges: Range[]; detected: boolean } {
  const store = openStore(o.analysisDir, video, o.hash);
  const file = path.join(store, "faces.json");
  const whole: Range = [0, o.durationMs || Number.MAX_SAFE_INTEGER];
  let cur = readJson(file) as StoreFaces | undefined;
  let changed = false;
  const want = o.keeps ? padRanges(o.keeps, FACE_PAD_MS, 3000) : [whole];
  const lacking = () =>
    missingRanges(want, cur?.ranges ?? []).filter(([a, b]) => b - a >= SLIVER_MS && a < whole[1] - SLIVER_MS);
  if (!cur || lacking().length) {
    for (const old of legacyFaces({ video, hash: o.hash, whole, edits: o.edits, oldCache: o.oldCache })) {
      const before = rangesMs(cur?.ranges ?? []);
      const ranges = mergeRanges([...(cur?.ranges ?? []), ...old.ranges]);
      if (cur && rangesMs(ranges) === before) continue;
      cur = {
        ranges,
        data: { ...old.data, ...cur?.data, samples: unionSamples(cur?.data.samples ?? [], old.data.samples) },
      };
      changed = true;
    }
    // imported: the script cache's face-bounds file is the store's output from now on, and its hash file would
    // claim the whole recording for what is only the cut (init.ts writes no new one)
    if (o.oldCache) rmSync(o.oldCache.hashFile, { force: true });
  }
  const todo = lacking().map(([a, b]): Range => [a, Math.min(b, whole[1])]);
  let detected = false;
  if (todo.length) {
    const secs = rangesMs(todo) / 1000;
    o.log?.(
      `→ Face positions: ${path.basename(video)}, ${secs.toFixed(0)} s in ${todo.length} stretches not found before`,
    );
    const got = o.detector ? o.detector(todo) : detect(video, todo, o.python(), o.repoRoot);
    cur = {
      ranges: mergeRanges([...(cur?.ranges ?? []), ...todo]),
      data: { ...got, ...cur?.data, samples: unionSamples(cur?.data.samples ?? [], got.samples) },
    };
    changed = detected = true;
  }
  cur ??= { ranges: [], data: { sampleIntervalMs: 200, samples: [] } };
  if (changed) {
    mkdirSync(store, { recursive: true });
    writeJsonAtomic(file, cur);
  }
  return { data: cur.data, ranges: cur.ranges, detected };
}

/** Whether `ranges` cover all of a recording `durationMs` long (to a sliver at either end). */
export const coversWhole = (ranges: Range[], durationMs: number): boolean =>
  durationMs > 0 && rangesMs(missingRanges([[0, durationMs]], ranges)) < SLIVER_MS * 2;
