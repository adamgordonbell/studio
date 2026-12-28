/**
 * state-dir.ts — where FST keeps per-project state on disk.
 *
 * By default each kind lives next to the code (`.fst-ignores/`, `.fst-resolved/`, `.fst-acks/`,
 * `.fst-session/` and so on). Set FST_STATE_DIR and all of them move under that one folder instead — the
 * offline test server does this so a test run never reads or writes the real state
 * (docs/fst-offline-plan.md). Read on every call, not at import, so a server can set it at boot.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type StateKind = "ignores" | "resolved" | "acks" | "session" | "marks" | "shadow" | "commands";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function fstStateDir(kind: StateKind): string {
  const base = process.env.FST_STATE_DIR;
  return base ? path.join(base, kind) : path.join(REPO_ROOT, `.fst-${kind}`);
}

/** A cheap "is it still the file I know" stamp: which file it is, its mtime at ns resolution and its
 *  size. Null when there is none yet, which is itself a state a competing writer can leave. */
export function stampOfState(target: string): string | null {
  const st = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeNs}:${st.size}` : null;
}

/** How long a lock may be held before it is taken to be left over. What is done under one is a read, a
 *  change in memory and a write, all synchronous: milliseconds. */
const LOCK_STALE_MS = 10_000;
const held = new Set<string>();
const nap = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Is the lock left over: its process gone, or it is older than anything done under one takes? */
function isLeftOver(lock: string): boolean {
  const st = fs.statSync(lock, { throwIfNoEntry: false });
  if (!st) return false; // let go of in between: the next try takes it
  if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return true;
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(lock, "utf8"));
  } catch {
    return false;
  }
  if (!pid) return false; // just made, its process id not written yet
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Make `name`, unless it is there: which process gets it is the file system's to say. */
function takes(name: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(name, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeSync(fd, String(process.pid));
    return true;
  } catch (err) {
    fs.rmSync(name, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

/** Do `work` with every other process kept from this state file (and this one from starting again in
 *  the middle): the editor's server and the commands write the same files. The lock is a file beside
 *  it, `<file>.lock`, with the holder's process id. Readers need none: a file is replaced whole. */
export function withStateLock<T>(target: string, work: () => T): T {
  if (held.has(target)) throw new Error(`${target} is being changed already: a change to a state file cannot start another`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const lock = `${target}.lock`;
  while (!takes(lock)) {
    // One process clears a left-over lock, and looks again once it is the one: another may have
    // cleared it and taken the lock since, and that one is not left over.
    if (isLeftOver(lock) && takes(`${lock}.clear`)) {
      try {
        if (isLeftOver(lock)) fs.rmSync(lock, { force: true });
      } finally {
        fs.rmSync(`${lock}.clear`, { force: true });
      }
    } else {
      if (isLeftOver(`${lock}.clear`)) fs.rmSync(`${lock}.clear`, { force: true });
      nap(5 + Math.random() * 10);
    }
  }
  held.add(target);
  try {
    return work();
  } finally {
    held.delete(target);
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Change a state file: read it, work out what it is to be, write that whole, with every other process
 * kept out from the read to the write. The only way there is to write one, since what is read before
 * the lock may be old by the write, and writing it back takes out what another process put in.
 * `change` gives undefined to leave the file as it is. Returns what the file now holds and, when it was
 * written, its stamp (`stampOfState`).
 */
export function updateStateFile<T>(target: string, how: { read: () => T; text: (now: T) => string }, change: (was: T) => T | undefined): { now: T; stamp?: string } {
  return withStateLock(target, () => {
    const was = how.read();
    const now = change(was);
    return now === undefined ? { now: was } : { now, stamp: writeStateFile(target, how.text(now)) };
  });
}

/** Write a state file whole, made ATOMIC by temp-file + rename (the folder is made if missing).
 *  These files are rewritten whole on every change, so a plain writeFileSync leaves a window in
 *  which a reader (or a crash) sees a truncated file, which `readStateFile` can only set aside:
 *  everything in it out of use. rename(2) within one directory is
 *  atomic, so a reader sees either the old file or the new one. Returns the stamp of the file it
 *  wrote (`stampOfState`), taken before the rename: afterwards it could be another process's. */
function writeStateFile(target: string, text: string): string {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    const stamp = stampOfState(tmp);
    if (!stamp) throw new Error(`${tmp} is gone before it could be put in place`);
    fs.renameSync(tmp, target);
    return stamp;
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* the temp file never landed */
    }
    throw err;
  }
}

/** The first free name for a set-aside copy: `<file>.corrupt`, then `.corrupt-2`, `-3` … */
function corruptName(target: string): string {
  const first = `${target}.corrupt`;
  let name = first;
  for (let n = 2; fs.existsSync(name); n++) name = `${first}-${n}`;
  return name;
}

/** Read a state file, the counterpart of `updateStateFile`. Undefined when there is none yet.
 *
 *  `pick` takes the parsed JSON and returns the part the caller wants, or undefined when the shape
 *  is wrong. A file that does not parse, or has the wrong shape, is renamed to a `.corrupt` copy
 *  beside it and reads as undefined: the caller starts from empty and its next write cannot replace
 *  the only copy of what was there. It is reported once, since the next read finds no file.
 *  `lost` says what being without it means, for that report.
 *
 *  A file that cannot be read at all (permissions, too many open files) throws, and so does what `pick`
 *  throws: the file may be sound. */
export function readStateFile<T>(target: string, pick: (json: unknown) => T | undefined, lost: string): T | undefined {
  let text: string;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let why = "it does not have the expected shape";
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    why = (err as Error).message;
  }
  const got = json === undefined ? undefined : pick(json);
  if (got !== undefined) return got;
  const aside = corruptName(target);
  fs.renameSync(target, aside); // a failure here throws: going on from empty would overwrite the file
  console.warn(`✖✖ CORRUPT STATE FILE: ${target} could not be read (${why}). It is kept as ${aside}, and this starts again from empty: ${lost}`);
  return undefined;
}

/** For `pick`: the list of objects under `key`, undefined when it is anything else. */
export function objectsUnder<T extends object>(json: unknown, key: string): T[] | undefined {
  const list = (json as Record<string, unknown> | null)?.[key];
  return Array.isArray(list) && list.every((x) => x !== null && typeof x === "object") ? (list as T[]) : undefined;
}
