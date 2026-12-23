/**
 * state-dir.ts — where FST keeps per-project state on disk.
 *
 * By default each kind lives next to the code (`.fst-ignores/`, `.fst-resolved/`, `.fst-acks/`,
 * `.fst-session/`). Set FST_STATE_DIR and all four move under that one folder instead — the
 * offline test server does this so a test run never reads or writes the real state
 * (docs/fst-offline-plan.md). Read on every call, not at import, so a server can set it at boot.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type StateKind = "ignores" | "resolved" | "acks" | "session" | "marks";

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

/** Write a state file whole, made ATOMIC by temp-file + rename (the folder is made if missing).
 *  These files are rewritten whole on every change, so a plain writeFileSync leaves a window in
 *  which a reader (or a crash) sees a truncated file, which `readStateFile` can only set aside:
 *  everything in it out of use. rename(2) within one directory is
 *  atomic, so a reader sees either the old file or the new one. Returns the stamp of the file it
 *  wrote (`stampOfState`), taken before the rename: afterwards it could be another process's. */
export function writeStateFile(target: string, text: string): string {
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

/** Read a state file, the counterpart of `writeStateFile`. Undefined when there is none yet.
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
