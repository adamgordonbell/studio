/**
 * fst/lint-cache.ts — the editor's lint result, kept across restarts.
 *
 * A lint of a long episode is about 20 s, most of it one rule, and a restart used to pay it
 * again for a project that had not changed. The result is a pure function of what goes in, so
 * it is kept on disk under a key made of ALL of that: the document's hash, the scope, a stamp of
 * the server's own code, and the size and time of every file the rules read (the label files,
 * the draft/transcript pairing and each file it names). Anything changing gives a different
 * key, which is a miss, and a miss is only the lint we would have run anyway.
 *
 * One entry per project (the latest head); it is cache, under the Descript cache root.
 * Within a run of the server, relints after edits reuse per rule instead (lib/lint/reuse.ts).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DESCRIPT_CACHE_DIR } from "../audio-cache-dir.js";

const DIR = path.join(DESCRIPT_CACHE_DIR, "lint");

const stat = (p: string): string => {
  try {
    const st = fs.statSync(p);
    return `${p}:${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return `${p}:absent`;
  }
};

/** A stamp of every `.ts` file under the given folders: any edit to the code is a new stamp. */
export function codeStamp(dirs: string[]): string {
  const h = crypto.createHash("sha1");
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      const f = path.join(d, n);
      const st = fs.statSync(f);
      if (st.isDirectory()) walk(f);
      else if (n.endsWith(".ts")) h.update(`${f}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
    }
  };
  for (const d of dirs) walk(d);
  return h.digest("hex");
}

export interface LintKeyParts {
  docHash: string;
  scope: unknown;
  code: string;
  /** folders whose every file is an input (the labels folder) */
  dirs: string[];
  /** single files that are inputs, present or not (the pairing manifest and what it names) */
  files: string[];
}

export function lintCacheKey(k: LintKeyParts): string {
  const h = crypto.createHash("sha1");
  h.update(`${k.docHash}\n${JSON.stringify(k.scope ?? null)}\n${k.code}\n`);
  for (const d of k.dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      /* no folder: nothing to stamp but its absence */
    }
    h.update(`${d}:${names.length}\n`);
    for (const n of names) h.update(stat(path.join(d, n)) + "\n");
  }
  for (const f of k.files) h.update(stat(f) + "\n");
  return h.digest("hex");
}

const fileFor = (projectId: string, dir: string): string => path.join(dir, `${projectId}.json`);

/** The cached issues for this exact key, or null. */
export function readLintCache<T>(projectId: string, key: string, dir: string = DIR): T[] | null {
  try {
    const c = JSON.parse(fs.readFileSync(fileFor(projectId, dir), "utf8")) as { key?: string; issues?: T[] };
    return c.key === key && Array.isArray(c.issues) ? c.issues : null;
  } catch {
    return null;
  }
}

export function writeLintCache<T>(projectId: string, key: string, issues: T[], dir: string = DIR): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${fileFor(projectId, dir)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ key, issues }));
    fs.renameSync(tmp, fileFor(projectId, dir));
  } catch {
    /* a cache that cannot be written costs a lint next time, nothing else */
  }
}
