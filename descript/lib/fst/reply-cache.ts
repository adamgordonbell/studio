/**
 * reply-cache.ts — server-side memo of the two big FST read replies, `/doc` and `/lint`.
 *
 * Both are pure functions of the open head and a few files on disk, and both were rebuilt on
 * every request: `/doc` stringified and gzipped the ~15 MB head (~0.8 s on a real episode),
 * `/lint` re-lifted the label silences for the sliver offers, re-parsed the multi-MB action log
 * and re-mapped every row (~0.4–0.6 s). The browser must never cache either (the head moves
 * under it), so the memo lives here, keyed by everything the reply reads:
 *
 *  - `refs`: in-memory inputs compared by IDENTITY — the head doc / resolved project and the
 *    lint issue array. The server never mutates a head in place (an edit produces a new doc,
 *    advanceHead swaps it; `headHash` already relies on this), so identity is content.
 *  - `stamp`: a string naming every other input — query parameters, and `fileStamp`/`dirStamp`
 *    of each file the reply reads (ignores, the action log, labels, mark sets), so a write by
 *    this server, the CLI or a hand edit changes the key.
 *
 * One slot per reply variant (e.g. per composition), each holding only its latest body, so the
 * memory is bounded by the variants in use — never by history.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/** A file's identity for cache keys: mtime (ns), size and inode; "-" when absent. A rewrite
 *  in place changes mtime, an atomic temp-file + rename changes the inode too. */
export function fileStamp(p: string): string {
  try {
    const st = fs.statSync(p, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return "-";
  }
}

/** Every file directly in `dir`, by name and fileStamp (sorted); "-" when the dir is absent. */
export function dirStamp(dir: string): string {
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return "-";
  }
  return names.map((n) => `${n}=${fileStamp(path.join(dir, n))}`).join(",");
}

/** A reply body, its gzip made on first use (only clients that accept gzip get it). */
export interface Body {
  readonly json: string;
  gz?: Buffer;
}

export const gzipOf = (b: Body): Buffer => (b.gz ??= zlib.gzipSync(Buffer.from(b.json)));

/** A body kept as its gzip only — for a reply too big to keep twice (the whole head doc is
 *  ~15 MB of JSON and ~2 MB gzipped), served to gzip clients alone. */
export const gzipOnly = (json: string): Body => ({ json: "", gz: zlib.gzipSync(Buffer.from(json)) });

interface Entry {
  refs: readonly unknown[];
  stamp: string;
  body: Body;
}

/** Latest body per slot, reused while its refs (by identity) and stamp are unchanged. */
export class ReplyCache {
  private readonly slots = new Map<string, Entry>();
  hits = 0;
  misses = 0;

  constructor(private readonly maxSlots = 16) {}

  get(slot: string, refs: readonly unknown[], stamp: string): Body | null {
    const e = this.slots.get(slot);
    if (e && e.stamp === stamp && e.refs.length === refs.length && e.refs.every((r, i) => r === refs[i])) {
      this.hits++;
      return e.body;
    }
    this.misses++;
    return null;
  }

  set(slot: string, refs: readonly unknown[], stamp: string, json: string | Body): Body {
    const body: Body = typeof json === "string" ? { json } : json;
    this.slots.delete(slot); // re-insert at the end: the Map's order is least-recently-set first
    this.slots.set(slot, { refs: [...refs], stamp, body });
    while (this.slots.size > this.maxSlots) this.slots.delete(this.slots.keys().next().value!);
    return body;
  }

  clear(): void {
    this.slots.clear();
  }

  get size(): number {
    return this.slots.size;
  }
}
