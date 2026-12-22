// The analysis store's background worker (docs/architecture.md § The analysis store). Compile never waits for the
// person matte: it records what each recording's cut keeps and what its layout needs (src/store.ts), and starts this
// worker, which makes the matte piece by piece, at low priority, one worker on the machine. A preview draws the plain
// picture where the matte is not made yet and picks the matte up as pieces land. A command that writes frames (render,
// still, clip) makes what its composition needs itself, in the foreground, taking turns with the worker through one
// lock: the worker holds it for one piece (MAX_PIECE_MS of footage) at a time.
//
//   ~/.cache/studio/analysis.lock/          held while a matte is being made (a directory: mkdir is atomic); its pid
//   ~/.cache/studio/analysis-worker.pid     the worker running now
//   ~/.cache/studio/analysis-queue.json     the analysis directories (a project's cache) the worker looks through
//   ~/.cache/studio/analysis-worker.log     what it did
//
// STUDIO_ANALYSIS=off starts no worker (the examples test sets it; so does any vitest run): the composition is the
// same either way, and a command that writes frames still makes what it needs. (STUDIO_ANALYSIS=onepass|separate
// chooses the helpers, src/tools/onepass.ts; `off,separate` does both.)
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Composition } from "../types/composition";
import { missingRanges, pieces, rangesMs, type Range } from "../lib/ranges";
import { listStores, matteWants, readManifest, type StoreManifest } from "../store";
import {
  ensureMatte,
  JOIN_MS,
  matteIndexFile,
  matteQualityFor,
  MatteUnavailableError,
  PAD_MS,
  readMatteIndex,
} from "./matte";
import { depthIndexFile, depthWants, DepthUnavailableError, ensureDepthVideo, readDepthIndex } from "./depth-video";

/** The longest stretch of footage analysed under one hold of the lock: about a minute of wall time on this Mac. */
export const MAX_PIECE_MS = 10_000;

const home = () => process.env.STUDIO_ANALYSIS_HOME ?? path.join(os.homedir(), ".cache", "studio");
const lockDir = () => path.join(home(), "analysis.lock");
const workerFile = () => path.join(home(), "analysis-worker.pid");
const queueFile = () => path.join(home(), "analysis-queue.json");
const logFile = () => path.join(home(), "analysis-worker.log");

/** No background worker: STUDIO_ANALYSIS=off (alone, or beside the helpers' choice, as `off,separate`:
 *  src/tools/onepass.ts analysisMode), or under a test runner. */
export const analysisOff = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.STUDIO_ANALYSIS ?? "").split(",").some((w) => w.trim() === "off") || !!env.VITEST;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const readPid = (file: string): number => {
  try {
    return Number(readFileSync(file, "utf-8").trim()) || 0;
  } catch {
    return 0;
  }
};

/** Take the analysis lock, waiting for whoever holds it (a stale one, its process gone, is taken over). */
export function acquireAnalysisLock(o: { log?: (s: string) => void; pollMs?: number } = {}): void {
  mkdirSync(home(), { recursive: true });
  let said = false;
  for (;;) {
    try {
      mkdirSync(lockDir());
      writeFileSync(path.join(lockDir(), "pid"), String(process.pid));
      return;
    } catch {
      const holder = readPid(path.join(lockDir(), "pid"));
      if (holder === process.pid) return;
      if (holder && !alive(holder)) {
        rmSync(lockDir(), { recursive: true, force: true });
        continue;
      }
      if (!holder) {
        // made but its pid not written yet, or left empty by a crash: give it a moment, then take it
        sleepSync(200);
        if (!readPid(path.join(lockDir(), "pid"))) rmSync(lockDir(), { recursive: true, force: true });
        continue;
      }
      if (!said) o.log?.(`Analysis: waiting for pid ${holder} to finish a piece of matte`);
      said = true;
      sleepSync(o.pollMs ?? 1000);
    }
  }
}

/**
 * Take the analysis lock only if it is free (or its holder is gone), without waiting: "taken", "mine" when this
 * process already holds it (then leave it for the holder to release), or false.
 */
export function tryAnalysisLock(): "taken" | "mine" | false {
  mkdirSync(home(), { recursive: true });
  for (let tries = 0; tries < 2; tries++) {
    try {
      mkdirSync(lockDir());
      writeFileSync(path.join(lockDir(), "pid"), String(process.pid));
      return "taken";
    } catch {
      const holder = readPid(path.join(lockDir(), "pid"));
      if (holder === process.pid) return "mine";
      if (!holder || alive(holder)) return false;
      rmSync(lockDir(), { recursive: true, force: true });
    }
  }
  return false;
}

export function releaseAnalysisLock(): void {
  if (readPid(path.join(lockDir(), "pid")) === process.pid) rmSync(lockDir(), { recursive: true, force: true });
}

export function withAnalysisLock<T>(fn: () => T, log?: (s: string) => void): T {
  acquireAnalysisLock({ log });
  try {
    return fn();
  } finally {
    releaseAnalysisLock();
  }
}

function readQueue(): string[] {
  try {
    return JSON.parse(readFileSync(queueFile(), "utf-8")) as string[];
  } catch {
    return [];
  }
}

/** Add a project's analysis directory to what the worker looks through. */
export function enqueue(analysisDir: string): void {
  const q = readQueue();
  const abs = path.resolve(analysisDir);
  if (q.includes(abs)) return;
  mkdirSync(home(), { recursive: true });
  writeFileSync(queueFile(), JSON.stringify([...q, abs]));
}

/** The worker running now, or 0. */
export const workerPid = (): number => {
  const pid = readPid(workerFile());
  return pid && alive(pid) ? pid : 0;
};

/** One piece of work: a stretch of a recording's person matte not made yet, needs before keeps. */
export interface Piece {
  store: string;
  manifest: StoreManifest;
  range: Range;
}

/** What the person matte of one store still lacks, in the order it is made: its needs first, then its keeps. */
export function pendingOf(store: string, m: StoreManifest, quality = matteQualityFor(false)): Range[] {
  const have = readMatteIndex(matteIndexFile(store, quality))?.ranges ?? [];
  const { needs, all } = matteWants(m, PAD_MS, JOIN_MS);
  return [...missingRanges(needs, have), ...missingRanges(missingRanges(all, needs), have)];
}

/** The next piece across the queued analysis directories, skipping stores in `skip` (failed this run). */
export function nextPiece(dirs: string[], skip = new Set<string>()): Piece | undefined {
  for (const dir of dirs)
    for (const { dir: store, manifest } of listStores(dir)) {
      if (skip.has(store) || !manifest.src || !existsSync(manifest.src)) continue;
      const todo = pendingOf(store, manifest);
      if (todo.length) return { store, manifest, range: pieces(todo, MAX_PIECE_MS)[0] };
    }
  return undefined;
}

/** Make one piece of matte (under the lock). False when the recording cannot have one here (then it is skipped). */
export function analysePiece(p: Piece, log: (s: string) => void): boolean {
  const m = p.manifest;
  try {
    withAnalysisLock(() => {
      ensureMatte(m.src!, {
        store: p.store,
        hash: m.hash,
        rangesMs: [p.range],
        padMs: 0,
        quality: matteQualityFor(false),
        readFrom: m.readFrom && existsSync(m.readFrom) ? m.readFrom : undefined,
        log,
      });
    }, log);
    return true;
  } catch (err) {
    if (!(err instanceof MatteUnavailableError)) log(`✗ ${m.video}: ${(err as Error).message.split("\n")[0]}`);
    else log(`${m.video}: ${err.message}`);
    return false;
  }
}

/**
 * Run until nothing is left: the background worker (`studio analyse --worker`), or in the foreground for one
 * project's analysis directory (`studio analyse`). Returns the ms of footage analysed.
 */
export function runAnalysis(o: { dirs?: string[]; worker?: boolean; log?: (s: string) => void } = {}): number {
  const log =
    o.log ??
    ((s: string) => {
      console.log(s);
    });
  if (o.worker) {
    const other = workerPid();
    if (other && other !== process.pid) return 0;
    mkdirSync(home(), { recursive: true });
    writeFileSync(workerFile(), String(process.pid));
  }
  const skip = new Set<string>();
  let done = 0;
  try {
    for (;;) {
      const p = nextPiece(o.dirs ?? readQueue(), skip);
      if (!p) break;
      if (!analysePiece(p, log)) skip.add(p.store);
      else done += p.range[1] - p.range[0];
    }
  } finally {
    if (o.worker && readPid(workerFile()) === process.pid) rmSync(workerFile(), { force: true });
  }
  return done;
}

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.ts");

/**
 * Queue a project's analysis directory and make sure a worker is running on it: detached, at nice 15, logging to
 * ~/.cache/studio/analysis-worker.log. Nothing under STUDIO_ANALYSIS=off or a test runner. Whether one was started.
 */
export function startWorker(analysisDir: string, log?: (s: string) => void): boolean {
  if (analysisOff()) return false;
  enqueue(analysisDir);
  if (workerPid()) return false;
  if (!nextPiece([path.resolve(analysisDir)])) return false;
  mkdirSync(home(), { recursive: true });
  const out = openSync(logFile(), "a");
  appendFileSync(logFile(), `\n${new Date().toISOString()} worker for ${analysisDir}\n`);
  const child = spawn("nice", ["-n", "15", process.execPath, ...process.execArgv, CLI, "analyse", "--worker"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, STUDIO_SCRIPT: "" },
  });
  child.unref();
  log?.(`Analysis: person matte in the background (pid ${child.pid}; studio analyse --status)`);
  return true;
}

/** How far each store under `analysisDir` has got: the person matte's share of what it wants, and the depth
 *  video's of the cut once one has been asked for (a depth index exists). */
export function analysisStatus(analysisDir: string): {
  video: string;
  store: string;
  wantS: number;
  doneS: number;
  pendingS: number;
  depth?: { wantS: number; doneS: number };
}[] {
  return listStores(analysisDir).map(({ dir, manifest }) => {
    const { all } = matteWants(manifest, PAD_MS, JOIN_MS);
    const pending = rangesMs(pendingOf(dir, manifest));
    const want = rangesMs(all);
    const depthIndex = readDepthIndex(depthIndexFile(dir));
    const depthWant = depthIndex ? rangesMs(depthWants(manifest)) : 0;
    return {
      video: manifest.video,
      store: dir,
      wantS: want / 1000,
      doneS: (want - pending) / 1000,
      pendingS: pending / 1000,
      ...(depthIndex
        ? { depth: { wantS: depthWant / 1000, doneS: (depthWant - rangesMs(depthPending(dir, manifest))) / 1000 } }
        : {}),
    };
  });
}

/** The longest stretch of footage one depth run makes under the lock: about 30 s of wall time at 4K. */
export const MAX_DEPTH_PIECE_MS = 60_000;

/** What the depth video of one store still lacks: the cut's kept stretches not made yet. */
export function depthPending(store: string, m: StoreManifest, wants = depthWants(m)): Range[] {
  return missingRanges(wants, readDepthIndex(depthIndexFile(store))?.ranges ?? []);
}

/**
 * The depth video of every recording under `analysisDir`, over its cut (`motion analyse --depth`), in the
 * foreground, a piece at a time under the analysis lock. Returns the ms of footage made.
 */
export function runDepthAnalysis(analysisDir: string, log: (s: string) => void = console.log): number {
  let done = 0;
  for (const { dir: store, manifest: m } of listStores(analysisDir)) {
    if (!m.src || !existsSync(m.src)) continue;
    const wants = depthWants(m);
    for (const range of pieces(depthPending(store, m, wants), MAX_DEPTH_PIECE_MS)) {
      try {
        withAnalysisLock(() => {
          ensureDepthVideo(m.src!, {
            store,
            hash: m.hash,
            rangesMs: [range],
            sampleMs: wants,
            padMs: 0,
            readFrom: m.readFrom && existsSync(m.readFrom) ? m.readFrom : undefined,
            log,
          });
        }, log);
      } catch (err) {
        if (!(err instanceof DepthUnavailableError)) throw err;
        log(`${m.video}: ${err.message}`);
        return done;
      }
      done += range[1] - range[0];
    }
  }
  return done;
}

/**
 * How much of the person matte a composition draws through is made: the share of the stretches its recordings'
 * stores need (all their scripts' needs), or undefined when it draws through none. For the preview's note.
 */
export function matteShare(composition: Composition, publicDir: string): number | undefined {
  const indexes = new Set<string>();
  for (const l of composition.layers)
    for (const e of l.entries) {
      const m = (e.props as { mattes?: Record<string, string> } | undefined)?.mattes;
      if (m?.person) indexes.add(path.resolve(publicDir, m.person));
    }
  if (!indexes.size) return undefined;
  let want = 0;
  let missing = 0;
  for (const file of indexes) {
    const m = readManifest(path.dirname(file));
    if (!m) continue;
    const { needs } = matteWants(m, PAD_MS, JOIN_MS);
    want += rangesMs(needs);
    missing += rangesMs(missingRanges(needs, readMatteIndex(file)?.ranges ?? []));
  }
  return want ? (want - missing) / want : 1;
}

/** The matte indexes' files a composition names, by mtime: changes as the worker adds pieces. */
export function matteFilesKey(composition: Composition, publicDir: string): string {
  const out: string[] = [];
  for (const l of composition.layers)
    for (const e of l.entries) {
      const m = (e.props as { mattes?: Record<string, string> } | undefined)?.mattes;
      if (m?.person) out.push(m.person);
    }
  return [...new Set(out)]
    .sort()
    .map((p) => {
      try {
        return `${p}:${statSync(path.resolve(publicDir, p)).mtimeMs}`;
      } catch {
        return `${p}:missing`;
      }
    })
    .join("|");
}
