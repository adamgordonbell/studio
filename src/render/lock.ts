// The render lock: one file per example, out/.render.lock, held by a render, a re-render
// (--range / --changed) or a clip while it writes into the out dir. A second one refuses, naming the
// holder; the preview's watcher waits for it before recompiling (compile rewrites composition.json
// and the deck videos, which a running render reads by path). The file holds the holder's pid and
// command; a lock whose process is gone is stale and is taken over.

import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

export const LOCK_FILE = ".render.lock";

export interface LockHolder {
  pid: number;
  command: string;
  startedAt: string;
}

export const lockPath = (outDir: string): string => path.join(outDir, LOCK_FILE);

/** Whether a process with this pid exists (one we may not signal still counts). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readHolder(file: string): LockHolder | undefined {
  try {
    const holder = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    if (typeof holder.pid === "number" && Number.isInteger(holder.pid)) {
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      return { pid: holder.pid, command: str(holder.command), startedAt: str(holder.startedAt) };
    }
  } catch {
    // missing or unreadable: no live holder
  }
  return undefined;
}

/**
 * The live holder of an out dir's render lock, or null. A lock whose process is gone (or whose file
 * is not a lock) is stale: it is removed and counts as not held.
 */
export function readRenderLock(outDir: string): LockHolder | null {
  const file = lockPath(outDir);
  const holder = readHolder(file);
  if (holder && pidAlive(holder.pid)) return holder;
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
  return null;
}

export class RenderLockedError extends Error {
  constructor(
    public readonly holder: LockHolder,
    public readonly outDir: string,
  ) {
    const since = holder.startedAt ? ` since ${holder.startedAt.replace("T", " ").slice(0, 19)}` : "";
    super(
      `${outDir} is in use by pid ${holder.pid} (${holder.command || "unknown command"}${since}) — ` +
        `wait for it to finish, or remove ${lockPath(outDir)} if that process is gone`,
    );
    this.name = "RenderLockedError";
  }
}

/**
 * Take the out dir's render lock for this process. Returns the release function; it removes the
 * file only while this process still holds it. Throws RenderLockedError when another live process
 * holds the lock.
 */
export function acquireRenderLock(outDir: string, command: string): () => void {
  mkdirSync(outDir, { recursive: true });
  const file = lockPath(outDir);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, command, startedAt: new Date().toISOString() } as LockHolder));
      closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (readHolder(file)?.pid !== process.pid) return; // someone else's by now
        try {
          unlinkSync(file);
        } catch {
          // already gone
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = readRenderLock(outDir); // removes a stale lock
      if (holder) throw new RenderLockedError(holder, outDir);
      // stale lock removed: try again
    }
  }
  throw new Error(`Could not take ${file}`);
}
