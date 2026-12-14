// The analysis store: one directory per recording, keyed by its picture hash, holding what Studio measures on the
// recording's frames, by source time (docs/architecture.md § The analysis store). Every script and layout that reads
// the recording shares it.
//
//   <cache>/analysis/<picture hash>/
//     manifest.json             the recording, the kept ranges each script's cut plays (keeps), the ranges a layout
//                               needs now (needs), and whether it is analysed eagerly (a camera)
//     faces.json                face positions, every sample with the ranges sampled (src/store-faces.ts)
//     person.<quality>.json     the person matte's index: the ranges made and the chunk files (src/tools/matte.ts)
//     person.<quality>.<n>.mp4  the matte, one file per piece analysed
//
// Faces are computed at compile (the planner needs them); the person matte by a background worker
// (src/tools/analysis-worker.ts) over every kept range of a camera's cut, or in the foreground by a command that
// writes frames (render, still, clip) over the ranges its composition needs. A re-cut adds only the source ranges no
// earlier cut kept. Ranges are ms of the recording, sorted and disjoint.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export type Range = [number, number];

export interface StoreManifest {
  version: 1;
  /** the recording, by name, and its picture hash (src/lib/cache.ts pictureHash): the store's key */
  video: string;
  hash: string;
  /** the recording, and a file with the same timestamps that is cheaper to decode (its proxy), as absolute paths:
   *  what the background worker reads */
  src?: string;
  readFrom?: string;
  /** a camera (studio.yaml `recordings:`): the person matte is made for every kept range, not only where needed */
  eager?: boolean;
  /** the source ranges each script's cut keeps, by script name */
  keeps: Record<string, Range[]>;
  /** the source ranges each script's layout draws through the person matte now: analysed first */
  needs: Record<string, Range[]>;
}

/** Sorted, merged ranges; ranges closer than `gapMs` join. */
export function mergeRanges(rs: Range[], gapMs = 0): Range[] {
  const out: Range[] = [];
  for (const [a, b] of [...rs].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gapMs) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of `want` that `have` does not cover. */
export function missingRanges(want: Range[], have: Range[]): Range[] {
  const out: Range[] = [];
  const h = mergeRanges(have);
  for (const [a, b] of mergeRanges(want)) {
    let cur = a;
    for (const [ha, hb] of h) {
      if (hb <= cur || ha >= b) continue;
      if (ha > cur) out.push([cur, ha]);
      cur = Math.max(cur, hb);
    }
    if (cur < b) out.push([cur, b]);
  }
  return out;
}

/** Each range grown by `padMs` either side (never before 0), merged when closer than `joinMs`. */
export const padRanges = (rs: Range[], padMs: number, joinMs = 0): Range[] =>
  mergeRanges(
    rs.map(([a, b]) => [Math.max(0, a - padMs), b + padMs]),
    joinMs,
  );

/** `rec` with `key` set to `ranges`, or without it when there are none. */
export const withRanges = (rec: Record<string, Range[]>, key: string, ranges: Range[]): Record<string, Range[]> => {
  const out = Object.fromEntries(Object.entries(rec).filter(([k]) => k !== key));
  if (ranges.length) out[key] = ranges;
  return out;
};

/** Total length of ranges, ms. */
export const rangesMs = (rs: Range[]): number => mergeRanges(rs).reduce((n, [a, b]) => n + (b - a), 0);

/** Split ranges into pieces no longer than `maxMs` (the worker analyses one piece at a time). */
export function pieces(rs: Range[], maxMs: number): Range[] {
  const out: Range[] = [];
  for (const [a, b] of rs) for (let x = a; x < b; x += maxMs) out.push([x, Math.min(b, x + maxMs)]);
  return out;
}

/** `<analysisDir>/<hash>/` */
export const storeDir = (analysisDir: string, hash: string): string => path.join(analysisDir, hash);
const manifestFile = (dir: string) => path.join(dir, "manifest.json");

export function readManifest(dir: string): StoreManifest | undefined {
  try {
    const m = JSON.parse(readFileSync(manifestFile(dir), "utf-8")) as StoreManifest;
    return m.version === 1 && m.hash ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Write a JSON file whole: a reader (the worker, a preview) never sees half of it. */
export function writeJsonAtomic(file: string, v: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v) + "\n");
  renameSync(tmp, file);
}

/**
 * The recording's store, made when missing, with the person mattes of the layout before it moved in (migrateMattes).
 * `update` changes the manifest (it is written only when it changed). Returns the store's directory.
 */
export function openStore(
  analysisDir: string,
  video: string,
  hash: string,
  update?: (m: StoreManifest) => void,
): string {
  const dir = storeDir(analysisDir, hash);
  mkdirSync(dir, { recursive: true });
  migrateMattes(analysisDir, hash);
  const old = readManifest(dir);
  const m: StoreManifest = old ?? { version: 1, video: path.basename(video), hash, keeps: {}, needs: {} };
  m.src = path.resolve(video);
  const before = JSON.stringify(m);
  update?.(m);
  if (!old || JSON.stringify(m) !== before) writeJsonAtomic(manifestFile(dir), m);
  return dir;
}

/**
 * Person mattes from before the store (`<analysisDir>/<hash>.person.<quality>.json` and its `….<n>.mp4` chunks) moved
 * into the recording's store as `person.<quality>.json` and `person.<quality>.<n>.mp4`, so nothing already made is
 * made again. A rename on the same disk: instant.
 */
export function migrateMattes(analysisDir: string, hash: string): void {
  let names: string[];
  try {
    names = readdirSync(analysisDir).filter((f) => f.startsWith(`${hash}.person.`));
  } catch {
    return;
  }
  const dir = storeDir(analysisDir, hash);
  for (const f of names.filter((n) => /\.person\.(fast|balanced|accurate)\.json$/.test(n))) {
    const q = f.split(".").at(-2)!;
    const to = path.join(dir, `person.${q}.json`);
    let index: { chunks?: { file: string }[] };
    try {
      index = JSON.parse(readFileSync(path.join(analysisDir, f), "utf-8")) as typeof index;
    } catch {
      continue;
    }
    if (existsSync(to)) continue; // the store has its own: the old one is left for `cache gc`
    mkdirSync(dir, { recursive: true });
    for (const c of index.chunks ?? []) {
      const n = c.file.startsWith(`${hash}.`) ? c.file.slice(hash.length + 1) : c.file;
      if (existsSync(path.join(analysisDir, c.file))) renameSync(path.join(analysisDir, c.file), path.join(dir, n));
      c.file = n;
    }
    writeJsonAtomic(to, index);
    unlinkSync(path.join(analysisDir, f)); // its chunks moved with it
  }
}

/** What the person matte is made over, in the order the worker makes it: every script's needs, then (a camera) every
 *  script's keeps; each padded as the matte pads (PAD_MS, JOIN_MS in src/tools/matte.ts). */
export function matteWants(m: StoreManifest, padMs: number, joinMs: number): { needs: Range[]; all: Range[] } {
  const needs = padRanges(Object.values(m.needs).flat(), padMs, joinMs);
  const keeps = m.eager ? padRanges(Object.values(m.keeps).flat(), padMs, joinMs) : [];
  return { needs, all: mergeRanges([...needs, ...keeps]) };
}

/** The person matte's progress over what the store wants: ms wanted, ms made, and the share made (1 when nothing). */
export function matteProgress(
  m: StoreManifest,
  have: Range[],
  padMs: number,
  joinMs: number,
): { wantMs: number; doneMs: number; share: number } {
  const { all } = matteWants(m, padMs, joinMs);
  const wantMs = rangesMs(all);
  const doneMs = wantMs - rangesMs(missingRanges(all, have));
  return { wantMs, doneMs, share: wantMs ? doneMs / wantMs : 1 };
}

/** Every store under an analysis directory: its directory and manifest. */
export function listStores(analysisDir: string): { dir: string; manifest: StoreManifest }[] {
  let names: string[];
  try {
    names = readdirSync(analysisDir);
  } catch {
    return [];
  }
  return names
    .map((n) => path.join(analysisDir, n))
    .map((dir) => ({ dir, manifest: readManifest(dir) }))
    .filter((s): s is { dir: string; manifest: StoreManifest } => !!s.manifest);
}

/** A recording's picture length in ms (0 when unreadable). */
export function videoDurationMs(file: string): number {
  for (const entry of ["stream=duration", "format=duration"])
    try {
      const out = execFileSync(
        "ffprobe",
        ["-v", "error", "-select_streams", "v:0", "-show_entries", entry, "-of", "csv=p=0", file],
        { encoding: "utf-8" },
      );
      const s = parseFloat(out);
      if (Number.isFinite(s) && s > 0) return Math.round(s * 1000);
    } catch {
      // unreadable: try the container's, then give up
    }
  return 0;
}
