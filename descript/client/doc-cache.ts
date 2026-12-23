// client/doc-cache.ts — the browser's copy of the last /doc it saw per project, so a NEW tab on a
// project another tab already loaded skips the big download (descript/CLAUDE.md → FST web client).
//
// What it saves: on the real project (~15 MB of doc JSON) /doc costs ~1 s before parse — the
// server's stringify + gzip of the whole doc, then ~2 MB on the wire. A hit replaces that with
// one small /doc reply plus an IndexedDB read.
//
// Why it can never show a stale doc: the cache only ever SUPPLIES bytes; the server decides
// whether they are current. loadDoc sends the cached hash as `/doc?have=<hash>`. The server
// answers with its head's seq + hash, and leaves the doc out only when its head hash IS that
// hash — so a hit is the same document, byte for byte, that a fresh download would have been
// (the hash is SHA-1 over serializeDoc, the same identity the edit tripwire rests on). Any other
// answer carries the full doc, and that is what the tab shows. A server that predates `have`
// ignores it and always sends the doc. After boot, the SSE plane works off the server's seq/hash
// exactly as before; nothing here is consulted again until the next loadDoc.
//
// IndexedDB, not the Cache API: the editor is served over plain HTTP on a custom host, which is
// not a secure context, and `caches` is secure-context-only. Storage is bounded: one entry per
// project (the latest version wins), at most MAX_PROJECTS projects (least recently used out).
// Every failure — no IndexedDB, a blocked open, quota — degrades to the plain download.
import type { DescriptDocument } from "../lib/types.js";
import { serializeDoc } from "../lib/hash-doc.js";

const DB_NAME = "fst-doc-cache";
const DB_VERSION = 1;
/** Bump when the stored shape changes: older records are ignored, then overwritten. */
const FORMAT = 1;
export const MAX_PROJECTS = 3;
/** When IndexedDB is taken to hang. It says so itself when it cannot open; this is for the browser that never
 *  answers. Not a guess at how fast it is: a machine under load takes longer than one, and the copy it then
 *  passes over saves the download, which is over a second on an episode. */
const HANGS_MS = 3_000;

/** The small per-project record read first: which version the cache holds. */
interface HeadRec { projectId: string; hash: string; at: number; v: number }
/** The doc's bytes, keyed the same way; `hash` repeats so a torn pair is detectable. */
interface DocRec { projectId: string; hash: string; text: string; v: number }

/** Where this tab's last doc came from — the boot-timing script and the cache spec read it. */
export const docCacheStats: { source: "none" | "network" | "cache"; reason?: string; writes: number } = { source: "none", writes: 0 };
/** The `reason` for a hit the server vouched for whose bytes could not be read back. */
export const UNREADABLE = "cached bytes unreadable";

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise<IDBDatabase | null>((resolve) => {
    try {
      if (typeof indexedDB === "undefined") { resolve(null); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains("heads")) d.createObjectStore("heads", { keyPath: "projectId" });
        if (!d.objectStoreNames.contains("docs")) d.createObjectStore("docs", { keyPath: "projectId" });
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => { d.close(); dbp = null; };   // a future version upgrading from another tab
        resolve(d);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbp;
}

function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

/** A pending read of one project's cached doc. `hash` settles fast (the small record; null on
 *  a miss or timeout) and is what goes to the server as `have`. `text()` resolves the bytes for
 *  that same hash, or null if the pair is missing or torn by a concurrent write. */
export interface CachedDoc { hash: Promise<string | null>; text: () => Promise<string | null> }

export function readCachedDoc(projectId: string): CachedDoc {
  const opened = db().then((d) => {
    if (!d) return null;
    try {
      const tx = d.transaction(["heads", "docs"], "readonly");
      // Both gets go out together; the head record answers first and the doc read overlaps the
      // /doc round trip instead of following it.
      return { head: reqP(tx.objectStore("heads").get(projectId) as IDBRequest<HeadRec | undefined>),
        doc: reqP(tx.objectStore("docs").get(projectId) as IDBRequest<DocRec | undefined>) };
    } catch { return null; }
  }).catch(() => null);
  const headHash = opened.then((o) => (o ? o.head : undefined))
    .then((h) => (h && h.v === FORMAT ? h.hash : null)).catch(() => null);
  const hash = Promise.race([headHash, new Promise<null>((r) => setTimeout(() => r(null), HANGS_MS))]);
  const text = () => Promise.all([hash, opened.then((o) => (o ? o.doc : undefined))])
    .then(([h, rec]) => (h && rec && rec.v === FORMAT && rec.hash === h ? rec.text : null))
    .catch(() => null);
  // An unread doc promise must not surface as an unhandled rejection.
  void opened.then((o) => o?.doc.catch(() => {}));
  return { hash, text };
}

/** Store `doc` as this project's cached version under `hash`, then evict down to MAX_PROJECTS.
 *  Serializing a 15 MB doc takes ~100 ms, so callers run this when the tab is idle; `stillCurrent`
 *  is re-checked right before serializing so a doc that has since been replaced (an edit, a
 *  refresh) is never written under a hash that no longer describes it. */
export async function writeCachedDoc(projectId: string, hash: string, doc: DescriptDocument,
  stillCurrent: () => boolean = () => true, opts: { rewrite?: boolean } = {}): Promise<boolean> {
  try {
    const d = await db();
    if (!d) return false;
    const have = await reqP(d.transaction("heads", "readonly").objectStore("heads").get(projectId) as IDBRequest<HeadRec | undefined>);
    // Already there (another tab wrote it): touch only. `rewrite` = this tab just found the bytes
    // under a matching head unreadable, so the head can't be trusted to mean they are there.
    if (have && have.v === FORMAT && have.hash === hash && !opts.rewrite) {
      await touch(d, projectId);
      return false;
    }
    if (!stillCurrent()) return false;
    const text = serializeDoc(doc);
    const tx = d.transaction(["heads", "docs"], "readwrite");
    const at = Date.now();
    tx.objectStore("docs").put({ projectId, hash, text, v: FORMAT } satisfies DocRec);
    tx.objectStore("heads").put({ projectId, hash, at, v: FORMAT } satisfies HeadRec);
    await txDone(tx);
    docCacheStats.writes++;
    await evict(d);
    return true;
  } catch { return false; }
}

/** Mark a project's entry as just used (the LRU clock for eviction). Read and written in one
 *  transaction: another tab's write between the two would get its head replaced by the old one,
 *  over the new bytes, and the next tab would find the copy unreadable and download it all. */
async function touch(d: IDBDatabase, projectId: string): Promise<void> {
  const tx = d.transaction("heads", "readwrite"), heads = tx.objectStore("heads");
  const got = heads.get(projectId) as IDBRequest<HeadRec | undefined>;
  got.onsuccess = () => { if (got.result) heads.put({ ...got.result, at: Date.now() }); };
  await txDone(tx);
}

export async function touchCachedDoc(projectId: string): Promise<void> {
  try {
    const d = await db();
    if (d) await touch(d, projectId);
  } catch { /* best effort */ }
}

async function evict(d: IDBDatabase): Promise<void> {
  const heads = await reqP(d.transaction("heads", "readonly").objectStore("heads").getAll() as IDBRequest<HeadRec[]>);
  if (heads.length <= MAX_PROJECTS) return;
  heads.sort((a, b) => b.at - a.at);
  const tx = d.transaction(["heads", "docs"], "readwrite");
  for (const h of heads.slice(MAX_PROJECTS)) {
    tx.objectStore("heads").delete(h.projectId);
    tx.objectStore("docs").delete(h.projectId);
  }
  await txDone(tx);
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

/** Run `fn` when the tab is idle (after boot's tiles and lint), so the serialize + write never
 *  competes with first paint. */
export function whenIdle(fn: () => void, delayMs = 1500): void {
  setTimeout(() => {
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
    if (ric) ric(fn, { timeout: 5000 }); else fn();
  }, delayMs);
}
