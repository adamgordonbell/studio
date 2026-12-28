/**
 * The ONE on-disk audio cache directory, shared by every module that downloads or decodes
 * source audio (downloads, decoded PCM, RMS energy). Foundation-level so both the `audio` and
 * `transport` concerns can import it without crossing a boundary.
 *
 * Why it lives here: the cache used to be `path.join(<module-dir>, ".audio-cache")`, computed
 * from each file's own location — so it resolved to three different dirs (lib/, lib/audio/,
 * lib/transport/). The same asset was then downloaded AND RMS-decoded into caches that couldn't
 * see each other: redundant work on first touch and ~3× the disk. A single stable path fixes
 * both. It sits under the Descript cache root (`DESCRIPT_CACHE_DIR`, `~/.cache/studio/descript`,
 * which also holds download-tracks.ts's video cache).
 *
 * Override the root with STUDIO_DESCRIPT_CACHE, or just the audio cache with STUDIO_AUDIO_CACHE
 * (e.g. a scratch dir in CI).
 *
 * It also owns the cache's eviction policy (`trimAudioCache`) for the same reason: every writer
 * already imports this file, so the GC can't drift out of sync with the directory it collects.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** Root of everything descript caches on disk: `<guid>.video` downloads here, audio under `audio/`. */
export const DESCRIPT_CACHE_DIR =
  process.env.STUDIO_DESCRIPT_CACHE ?? path.join(os.homedir(), ".cache", "studio", "descript");

export const AUDIO_CACHE_DIR = process.env.STUDIO_AUDIO_CACHE ?? path.join(DESCRIPT_CACHE_DIR, "audio");

// ── the slot ─────────────────────────────────────────────────────────────────
// An asset's audio has ONE place on this machine: `<guid>.audio` here (`<guid>.original.audio`
// for the untouched upload). Every consumer asks the fetcher for the asset and gets that path.
// The slot is filled one of two ways: the download writes the file, or, when the file that was
// uploaded is still on this machine, `seedAudioSlot` puts a symbolic link to it there. So there
// is no separate "local files" path anywhere downstream.

/** Where an asset's audio is cached. */
export function audioSlotPath(assetGuid: string, quality: "original" | "transcribable" = "transcribable", dir: string = AUDIO_CACHE_DIR): string {
  return path.join(dir, `${assetGuid}${quality === "original" ? ".original" : ""}.audio`);
}

/** A file on a cloud-synced mount (macOS File Provider: Google Drive, Dropbox, iCloud). Reading
 *  it can stream from the network, so it is too slow to work from in place. */
export function isCloudFile(file: string): boolean {
  let real = path.resolve(file);
  try {
    real = fs.realpathSync(real);
  } catch {
    /* judge the path as given */
  }
  return real.includes(`${path.sep}Library${path.sep}CloudStorage${path.sep}`) || real.includes(`${path.sep}Library${path.sep}Mobile Documents${path.sep}`);
}

/**
 * Put a local file (the one that was uploaded as this asset) in the asset's slots, so nothing
 * downloads it. Returns the slots it filled. A slot that already holds a file is left alone.
 *
 * - A file on local disk is LINKED (a symbolic link, not a hard link): it stays where it is,
 *   the cache never owns it, and if it moves the link is dead, which `fs.existsSync` reads as
 *   an empty slot, so the next fetch downloads.
 * - A file on a cloud mount is COPIED in once (`mode` "auto" decides by `isCloudFile`): one slow
 *   read, then everything works from local disk. The copy is ordinary cache: unused for the TTL
 *   it is evicted, and the next use fills the slot again.
 */
export function seedAudioSlot(assetGuid: string, localFile: string, dir: string = AUDIO_CACHE_DIR, mode: "auto" | "link" | "copy" = "auto"): string[] {
  const target = path.resolve(localFile);
  if (!fs.existsSync(target)) throw new Error(`seedAudioSlot: no such file: ${target}`);
  fs.mkdirSync(dir, { recursive: true });
  const copy = mode === "copy" || (mode === "auto" && isCloudFile(target));
  const filled: string[] = [];
  // Empty a slot for filling: false when it holds a real file, or already the right link.
  const clear = (slot: string, want: string): boolean => {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(slot);
    } catch {
      return true;
    }
    if (!st.isSymbolicLink()) return false;
    if (fs.existsSync(slot) && fs.realpathSync(slot) === fs.realpathSync(want)) return false;
    fs.unlinkSync(slot);
    return true;
  };
  const main = audioSlotPath(assetGuid, "transcribable", dir);
  const original = audioSlotPath(assetGuid, "original", dir);
  if (copy) {
    if (clear(main, main)) {
      const tmp = `${main}.tmp-${process.pid}`;
      fs.copyFileSync(target, tmp);
      fs.renameSync(tmp, main);
      filled.push(main);
    }
    // the untouched upload is the same file: point that slot at the copy
    if (clear(original, main)) {
      fs.symlinkSync(path.basename(main), original);
      filled.push(original);
    }
  } else {
    for (const slot of [main, original]) {
      if (!clear(slot, target)) continue;
      fs.symlinkSync(target, slot);
      filled.push(slot);
    }
  }
  return filled;
}

// ── garbage collection ───────────────────────────────────────────────────────
// Nothing in here is precious: a `<guid>.audio` re-downloads, a `peaks-*.f32`
// re-decodes with one ffmpeg run, a `.rms` recomputes. Left alone it reached
// 25 GB on a 19 GB-free disk, so the cache evicts on two rules:
//
//   1. Idle TTL — anything untouched for TTL_DAYS goes, even under the cap.
//      Work here is project-shaped (weeks on one episode, then move on), so the
//      residue of a finished episode should leave on its own schedule rather
//      than waiting for the next disk-pressure event.
//   2. Size cap — LRU across ALL classes in one pool, the backstop for spikes
//      within a single project (one episode's forensics added ~10 GB in a week).
//      It leaves alone what a running process is using, and, for a few minutes, anything
//      just used. It used to leave everything read in the last hour, whoever read it, and
//      test runs that end after minutes held a 12 GB cap at 68 GB.
//
// "Untouched" means unread, not old: the f32 key is md5(path:size:mtimeMs) and therefore
// irreversible, so "is this entry stale?" can't be answered by inspection — but "has anyone
// read it this month?" can, and that's the question that actually matters.
//
// The filesystem will NOT answer it for us. Measured on this Mac (APFS, /System/Volumes/Data):
// a read never moves atime — not for a page-cached file, not for an 823 MB file untouched for
// 5 days, not 110 s later. So atime sits frozen at creation, and a bare atime policy silently
// degrades into "evict whatever was written longest ago" — which would drop a file you've read
// every day this month. The cache therefore stamps its own last-used time: readers call
// `noteCacheUse()`, which writes atime explicitly (throttled to once in a few minutes per file,
// mtime preserved). The stamp says when, not who: which process uses an entry is in
// `in-use/<pid>`, a list of the entries that process has used (`readInUse`).

/** Days without a read before an entry is dropped. Override: STUDIO_AUDIO_CACHE_TTL_DAYS (0 = no TTL). */
const DEFAULT_TTL_DAYS = 21;
/** Cap for the whole cache. Override: STUDIO_AUDIO_CACHE_GB (0 = uncapped). */
const DEFAULT_CAP_GB = 12;
/** A `tmp-*` older than this is a crashed decode, not an in-flight one (ffmpeg bumps mtime as it writes). */
const TMP_MAX_AGE_MS = 60 * 60 * 1000;
/** An entry a process that is still running used this recently is its working set: the cap leaves it. */
const LIVE_WINDOW_MS = 60 * 60 * 1000;
/** The cap leaves any entry used this recently, whoever used it: a writer that has not listed it
 *  yet, or a run that just ended and may start again. */
const GRACE_MS = 10 * 60 * 1000;
/** Where each process lists the entries it has used: one file per pid. */
const IN_USE_DIR = "in-use";
/** Opportunistic callers trim at most this often per process. */
const TRIM_INTERVAL_MS = 10 * 60 * 1000;

export interface TrimVictim {
  file: string;
  size: number;
  /** Which rule selected it. */
  reason: "tmp" | "ttl" | "cap";
  /** Days since last read (atime), at trim time. */
  idleDays: number;
}

export interface TrimResult {
  /** Files considered: the whole tree, tmp files included. */
  scanned: number;
  bytesBefore: number;
  bytesAfter: number;
  bytesFreed: number;
  victims: TrimVictim[];
  /** True when the cap is still exceeded because everything left is in use or was just used. */
  capHeldByLiveSet: boolean;
}

export interface TrimOptions {
  dir?: string;
  ttlDays?: number;
  capBytes?: number;
  /** Report what would go without unlinking anything. */
  dryRun?: boolean;
  /** Paths to protect regardless of age — the entry the caller just wrote. */
  keep?: readonly string[];
}

function envNumber(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The in-flight shapes writers use: `tmp-<uuid>.pcm`, `<final>.tmp-<pid>`, `<final>.tmp`, mts `<i>.mp4.partial`. */
function isTmpName(name: string): boolean {
  return name.startsWith("tmp-") || name.includes(".tmp-") || name.endsWith(".tmp") || name.endsWith(".partial");
}

export interface CacheEntry { file: string; size: number; lastUsedMs: number; mtimeMs: number; tmp: boolean }

/** Every file of the cache, and the links whose file is gone; null when `dir` does not exist.
 *  The whole tree: `mts/<asset>/<source>/<i>.mp4` (export-wav's AAC proxy fragments) lives in
 *  subdirectories and is cache like everything else. Each file is its own entry. */
function cacheEntries(dir: string): { entries: CacheEntry[]; dangling: string[] } | null {
  const entries: CacheEntry[] = [];
  const dangling: string[] = [];
  const walk = (d: string): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(d);
    } catch {
      return false;
    }
    for (const name of names) {
      const file = path.join(d, name);
      if (d === dir && name === IN_USE_DIR) continue; // the lists below, not cache
      try {
        const st = fs.lstatSync(file);
        if (st.isDirectory()) walk(file);
        // atime is the signal, but a noatime mount would freeze it at creation and make the TTL
        // evict live files; mtime as a floor degrades that case to "age since written".
        else if (st.isFile()) entries.push({ file, size: st.size, lastUsedMs: Math.max(st.atimeMs, st.mtimeMs), mtimeMs: st.mtimeMs, tmp: isTmpName(name) });
        // A seeded slot (seedAudioSlot) is a link to a file outside the cache: it has no size
        // to evict, so it is never an entry.
        else if (st.isSymbolicLink() && !fs.existsSync(file)) dangling.push(file);
      } catch {
        /* vanished mid-scan — someone else's GC or a rename; fine */
      }
    }
    return true;
  };
  return walk(dir) ? { entries, dangling } : null;
}

/** Which class an entry belongs to, for the stats table. */
function classOf(e: CacheEntry, dir: string): string {
  if (e.tmp) return "tmp (crashed writes)";
  if (path.relative(dir, e.file).startsWith(`mts${path.sep}`)) return "proxy fragments (mts/)";
  if (e.file.endsWith(".f32")) return "decoded PCM (.f32)";
  if (e.file.endsWith(".rms")) return "energy (.rms)";
  if (e.file.endsWith(".video")) return "video downloads";
  if (e.file.endsWith(".audio")) return "audio downloads";
  return "other";
}

export interface AudioCacheStats {
  /** per class of file, the biggest first */
  classes: { name: string; files: number; bytes: number; maxIdleDays: number }[];
  bytes: number;
}

/** What the cache holds, by class: the same files `trimAudioCache` weighs. Null when it does not exist. */
export function audioCacheStats(dir: string = AUDIO_CACHE_DIR): AudioCacheStats | null {
  const found = cacheEntries(dir);
  if (found === null) return null;
  const now = Date.now();
  const byClass = new Map<string, AudioCacheStats["classes"][number]>();
  for (const e of found.entries) {
    const name = classOf(e, dir);
    const cur = byClass.get(name) ?? { name, files: 0, bytes: 0, maxIdleDays: 0 };
    cur.files++;
    cur.bytes += e.size;
    cur.maxIdleDays = Math.max(cur.maxIdleDays, (now - e.lastUsedMs) / 86_400_000);
    byClass.set(name, cur);
  }
  return { classes: [...byClass.values()].sort((a, b) => b.bytes - a.bytes), bytes: found.entries.reduce((s, e) => s + e.size, 0) };
}

// ── which process uses what ──

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0); // asks, sends nothing
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // someone else's, but running
  }
};

/** The entries (paths) that running processes have used, from their `in-use/<pid>` lists; the
 *  lists of processes that have ended are named so a trim can drop them. */
function readInUse(dir: string): { inUse: Set<string>; ended: string[] } {
  const inUse = new Set<string>();
  const ended: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, IN_USE_DIR));
  } catch {
    /* no process has listed anything */
  }
  for (const name of names) {
    const list = path.join(dir, IN_USE_DIR, name);
    if (!isRunning(Number(name))) {
      ended.push(list);
      continue;
    }
    try {
      for (const rel of fs.readFileSync(list, "utf8").split("\n")) if (rel) inUse.add(path.resolve(dir, rel));
    } catch {
      /* gone meanwhile */
    }
  }
  return { inUse, ended };
}

const listed = new Set<string>();

/** Add `file` to this process's `in-use` list, once. Only for entries of the cache in `dir`. */
export function noteInUse(file: string, dir: string = AUDIO_CACHE_DIR): void {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  const key = path.join(dir, rel);
  if (listed.has(key) || !rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  try {
    if (!fs.existsSync(dir)) return;
    fs.mkdirSync(path.join(dir, IN_USE_DIR), { recursive: true });
    fs.appendFileSync(path.join(dir, IN_USE_DIR, String(process.pid)), `${rel}\n`);
    listed.add(key);
  } catch {
    /* unlisted, it still has the grace period */
  }
}

export interface EvictionPolicy {
  now: number;
  /** 0 = no TTL */
  ttlDays: number;
  /** 0 = uncapped */
  capBytes: number;
  /** never evicted (resolved paths): the entry the caller just wrote */
  keep?: ReadonlySet<string>;
  /** entries (resolved paths) that running processes have used (`readInUse`) */
  inUse?: ReadonlySet<string>;
}

/**
 * Which entries go: crashed tmp files, then idle ones past the TTL, then the least recently used
 * until the rest is under the cap. The cap leaves an entry a running process used within the hour
 * and any entry used within the last ten minutes; tmp files go by their own rule only (a slow
 * writer is not a cold entry). Decides only: no file is read or touched.
 */
export function chooseEvictions(entries: readonly CacheEntry[], p: EvictionPolicy): { victims: TrimVictim[]; capHeldByLiveSet: boolean } {
  const idleDays = (e: CacheEntry): number => (p.now - e.lastUsedMs) / 86_400_000;
  const kept = (e: CacheEntry): boolean => p.keep?.has(path.resolve(e.file)) ?? false;
  const victims: TrimVictim[] = [];
  let left = entries.reduce((s, e) => s + e.size, 0);
  const condemn = (e: CacheEntry, reason: TrimVictim["reason"]): void => {
    left -= e.size;
    victims.push({ file: e.file, size: e.size, reason, idleDays: idleDays(e) });
  };

  const survivors: CacheEntry[] = [];
  for (const e of entries) {
    if (kept(e)) continue;
    if (e.tmp) {
      if (p.now - e.mtimeMs > TMP_MAX_AGE_MS) condemn(e, "tmp");
    } else if (p.ttlDays > 0 && idleDays(e) >= p.ttlDays) condemn(e, "ttl");
    else survivors.push(e);
  }
  if (p.capBytes <= 0) return { victims, capHeldByLiveSet: false };
  for (const e of survivors.sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
    if (left <= p.capBytes) break;
    const window = p.inUse?.has(path.resolve(e.file)) ? LIVE_WINDOW_MS : GRACE_MS;
    if (p.now - e.lastUsedMs >= window) condemn(e, "cap");
  }
  return { victims, capHeldByLiveSet: left > p.capBytes };
}

/**
 * Evict from the audio cache: crashed tmp files, then idle entries, then LRU down to the cap.
 *
 * Safe to run at any moment, including while the server is serving peaks from these files:
 * readers reopen per call and `cachedPcmIfReady()` already treats a missing file as "needs a
 * cold decode". The whole tree is scanned, including `mts/`.
 */
export function trimAudioCache(opts: TrimOptions = {}): TrimResult {
  const dir = opts.dir ?? AUDIO_CACHE_DIR;
  const ttlDays = opts.ttlDays ?? envNumber("STUDIO_AUDIO_CACHE_TTL_DAYS") ?? DEFAULT_TTL_DAYS;
  const capGb = envNumber("STUDIO_AUDIO_CACHE_GB");
  const capBytes = opts.capBytes ?? (capGb === null ? DEFAULT_CAP_GB * 1e9 : capGb * 1e9);
  const keep = new Set((opts.keep ?? []).map((p) => path.resolve(p)));
  const now = Date.now();

  const found = cacheEntries(dir);
  if (found === null) {
    return { scanned: 0, bytesBefore: 0, bytesAfter: 0, bytesFreed: 0, victims: [], capHeldByLiveSet: false };
  }
  const { entries, dangling } = found;
  const { inUse, ended } = readInUse(dir);
  // a seeded slot whose file is gone, and the lists of processes that have ended
  if (!opts.dryRun) {
    for (const f of [...dangling, ...ended]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  }

  const bytesBefore = entries.reduce((s, e) => s + e.size, 0);
  const { victims, capHeldByLiveSet } = chooseEvictions(entries, { now, ttlDays, capBytes, keep, inUse });

  let freed = 0;
  if (!opts.dryRun) {
    for (const v of victims) {
      try {
        fs.unlinkSync(v.file);
        freed += v.size;
      } catch {
        /* already gone */
      }
    }
    // Drop subdirectories the eviction emptied (deepest first); never the cache root.
    const dirs = new Set<string>();
    for (const v of victims) {
      for (let d = path.dirname(v.file); d.startsWith(dir + path.sep); d = path.dirname(d)) dirs.add(d);
    }
    for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(d); // fails (and is skipped) unless empty
      } catch {
        /* not empty */
      }
    }
  } else {
    freed = victims.reduce((s, v) => s + v.size, 0);
  }

  return {
    scanned: entries.length,
    bytesBefore,
    bytesAfter: bytesBefore - freed,
    bytesFreed: freed,
    victims,
    capHeldByLiveSet,
  };
}

/** Per-path throttle for the last-used stamp. Under GRACE_MS and LIVE_WINDOW_MS, or an entry read
 *  all along would look idle to the cap. */
const noteThrottleMs = 3 * 60 * 1000;
const lastNoted = new Map<string, number>();

/**
 * Mark cache entries as used, so the TTL/LRU can see them. Call from every cache-HIT path
 * (a hit is exactly the event the filesystem fails to record — see the header).
 *
 * Writes atime and preserves mtime; nothing keys off a cache file's own mtime, but leaving it
 * alone keeps `ls -l` honest and keeps the mtime floor meaningful for noatime-ish volumes.
 * Silent on failure — a missing stamp costs a re-decode, never a wrong answer.
 */
export function noteCacheUse(paths: string | readonly string[]): void {
  const now = Date.now();
  for (const p of typeof paths === "string" ? [paths] : paths) {
    const prev = lastNoted.get(p);
    if (prev !== undefined && now - prev < noteThrottleMs) continue;
    lastNoted.set(p, now);
    noteInUse(p);
    try {
      // A seeded slot is a link to the user's own file (see seedAudioSlot): never stamp through it.
      if (fs.lstatSync(p).isSymbolicLink()) continue;
      const st = fs.statSync(p);
      fs.utimesSync(p, new Date(now), st.mtime);
    } catch {
      /* evicted or never existed */
    }
  }
}

/** Test seam: forget the per-path throttle. */
export function resetCacheUseThrottle(): void {
  lastNoted.clear();
}

let lastTrimMs = 0;

/**
 * Trim from a hot path — after writing a new cache entry. Throttled per process and
 * never throws, so call sites stay a one-liner that can't break a download or a decode.
 * `STUDIO_AUDIO_CACHE_NO_GC=1` disables it (leaves the explicit `descript prune-audio` path).
 */
export function maybeTrimAudioCache(keep?: readonly string[]): void {
  for (const f of keep ?? []) noteInUse(f); // just written, and about to be read
  if (process.env.STUDIO_AUDIO_CACHE_NO_GC === "1") return;
  const now = Date.now();
  if (now - lastTrimMs < TRIM_INTERVAL_MS) return;
  lastTrimMs = now;
  try {
    trimAudioCache({ keep });
  } catch {
    /* GC is best-effort; the explicit CLI is the fallback */
  }
}
