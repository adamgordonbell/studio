// client/audio-store.ts — recorded audio kept in the browser, so playback of it needs no connection.
//
// In: a page of one recording (client/reality-buffers.ts: 30 s, as recorded). Out: its bytes again, in this
// tab or the next. A page is named by its recording's asset guid, never by the track that plays it: a track
// given another recording asks for other names, so what is kept can be unused but not wrong. Edits change
// which parts of a recording play and never the recording.
//
// IndexedDB, not the Cache API: see client/doc-cache.ts. Bounded: CAP_BYTES, the longest unused out first.
// Every failure (no IndexedDB, a blocked open, quota) degrades to the plain download.

const DB_NAME = "fst-audio", DB_VERSION = 1;
/** Part of every name. Bump when the server's page changes (its rate, its length, its format). */
const FORMAT = 1;
export const CAP_BYTES = 1_000_000_000;
/** When IndexedDB is taken to hang (client/doc-cache.ts). */
const HANGS_MS = 3_000;

interface Meta { key: string; at: number; size: number }

/** The name of one page of one recording; null for a recording with no guid, which is not kept. */
export const pageKey = (assetGuid: string | null | undefined, page: number): string | null =>
  assetGuid ? `${FORMAT}:${assetGuid}@${page}` : null;

/** What has to go for `size` more bytes to fit under `cap`: the longest unused first. */
export function toEvict(kept: readonly Meta[], size: number, cap: number): string[] {
  let over = kept.reduce((n, m) => n + m.size, size) - cap;
  const out: string[] = [];
  for (const m of [...kept].sort((a, b) => a.at - b.at)) {
    if (over <= 0) break;
    out.push(m.key);
    over -= m.size;
  }
  return out;
}

export interface AudioStore {
  /** Is it here, as far as this tab knows? Another tab may have put it out since. */
  holds(key: string): boolean;
  get(key: string): Promise<ArrayBuffer | null>;
  /** False when it could not be kept. The bytes are copied before this returns. */
  put(key: string, bytes: ArrayBuffer): Promise<boolean>;
  /** Settles when what was put so far is kept, or was refused. */
  settled(): Promise<unknown>;
  /** Settles when `holds` can be asked. */
  ready: Promise<void>;
}

const reqP = <T>(r: IDBRequest<T>): Promise<T> => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = (tx: IDBTransaction): Promise<void> =>
  new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });

/** Its answer, or null when it hangs: what is kept must never hold up what plays. */
const soon = <T>(p: Promise<T | null>): Promise<T | null> => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), HANGS_MS))]);

function open(): Promise<IDBDatabase | null> {
  const opened = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("meta", { keyPath: "key" });
        req.result.createObjectStore("pages");
      };
      req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return soon(opened);
}

export function openAudioStore(cap = CAP_BYTES): AudioStore {
  const held = new Set<string>();
  const db = open();
  const ready = db
    .then((d) => d && reqP(d.transaction("meta").objectStore("meta").getAllKeys()))
    .then((keys) => { for (const k of keys ?? []) if (typeof k === "string") held.add(k); })
    .catch(() => {});
  let writes: Promise<unknown> = Promise.resolve();
  return {
    ready,
    settled: () => writes,
    holds: (key) => held.has(key),
    get: (key) => soon(read(key)),
    put(key, given) {
      const wrote = write(key, given);
      writes = Promise.all([writes, wrote]);
      return wrote;
    },
  };
  async function read(key: string): Promise<ArrayBuffer | null> {
    try {
      const d = await db;
      if (!d) return null;
      const tx = d.transaction(["meta", "pages"], "readwrite");
      const bytes = await reqP(tx.objectStore("pages").get(key) as IDBRequest<ArrayBuffer | undefined>);
      if (!bytes) { held.delete(key); return null; }
      tx.objectStore("meta").put({ key, at: Date.now(), size: bytes.byteLength } satisfies Meta);
      return bytes;
    } catch { return null; }
  }
  async function write(key: string, given: ArrayBuffer): Promise<boolean> {
    try {
      const bytes = given.slice(0);
      const d = await db;
      if (!d) return false;
      const tx = d.transaction(["meta", "pages"], "readwrite"), meta = tx.objectStore("meta"), pages = tx.objectStore("pages");
      const done = txDone(tx);
      done.catch(() => {});   // read below; a failure before that is the same refusal
      const kept = (await reqP(meta.getAll() as IDBRequest<Meta[]>)).filter((m) => m.key !== key);
      const out = toEvict(kept, bytes.byteLength, cap);
      for (const k of out) { meta.delete(k); pages.delete(k); }
      meta.put({ key, at: Date.now(), size: bytes.byteLength } satisfies Meta);
      pages.put(bytes, key);
      await done;
      for (const k of out) held.delete(k);
      held.add(key);
      return true;
    } catch { return false; }
  }
}
