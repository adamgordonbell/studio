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

/** Write a state file whole, made ATOMIC by temp-file + rename (the folder is made if missing).
 *  These files are rewritten whole on every change, so a plain writeFileSync leaves a window in
 *  which a reader (or a crash) sees a truncated file, and most readers here take an unparseable
 *  file as an EMPTY one: total silent loss at the next write. rename(2) within one directory is
 *  atomic, so a reader sees either the old file or the new one. */
export function writeStateFile(target: string, text: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* the temp file never landed */
    }
    throw err;
  }
}
