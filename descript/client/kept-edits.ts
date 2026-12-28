// client/kept-edits.ts — where the edits that wait are kept: IndexedDB, so that they outlive a reload, the tab
// and the browser, and which tab sends which.
//
//   in      the edits of lib/fst/outbox.ts, and the ignore marks of the Problems list (`Note`)
//   out     what was kept before, of this tab and of tabs that are gone
//   not     when one is sent, or what it does
//
// IndexedDB and BroadcastChannel work over plain HTTP too, where the editor may be served; Web Locks, which
// would say outright whether a tab still lives, do not. So a tab asks, and one that does not answer is gone.
// Two tabs that take up the same edit do no harm: it is made once, by its id (cli/fst/command-ledger.ts).
import type { Kept } from "../lib/fst/outbox.js";
import type { MadeHere } from "../lib/fst/made-here.js";
import type { IgnoreBody } from "../lib/fst/routes.js";

export type KeptEdit = Kept<MadeHere>;
/** A finding set aside, or brought back, that the server has not been told of. */
export interface Note { id: string; tab: string; on: boolean; body: IgnoreBody & { comp: string; projectId: string } }

const DB_NAME = "fst-kept-edits";
const STORES = ["edits", "notes"] as const;
type Name = (typeof STORES)[number];

let opened: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { for (const s of STORES) req.result.createObjectStore(s, { keyPath: "id" }); };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); opened = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB did not open"));
  });
  opened.catch(() => { opened = null; });
  return opened;
}
/** Resolves once it is on the disk, not merely asked for. */
async function write(name: Name, change: (s: IDBObjectStore) => void): Promise<void> {
  const tx = (await db()).transaction(name, "readwrite", { durability: "strict" });
  change(tx.objectStore(name));
  await new Promise<void>((done, failed) => {
    tx.oncomplete = () => done();
    tx.onerror = tx.onabort = () => failed(tx.error ?? new Error("not stored"));
  });
}
async function all<T>(name: Name): Promise<T[]> {
  const req = (await db()).transaction(name, "readonly").objectStore(name).getAll() as IDBRequest<T[]>;
  return new Promise((done, failed) => { req.onsuccess = () => done(req.result); req.onerror = () => failed(req.error ?? new Error("not read")); });
}

export const keep = {
  put: (e: KeptEdit) => write("edits", (s) => { s.put(e); }),
  drop: (ids: string[]) => write("edits", (s) => { for (const id of ids) s.delete(id); }),
};
export const keepNote = {
  put: (n: Note) => write("notes", (s) => { s.put(n); }),
  drop: (id: string) => write("notes", (s) => { s.delete(id); }),
};

// ── whose they are ──

const TAB_KEY = "fst-tab";
/** ms — how long a tab has to say that it is there. */
const ANSWERS_MS = 300;
type Said = { ask: string } | { here: string };

/** This tab's name: the same after a reload. A copy of a tab has the other's until `mine` finds that out. */
let tab: string | null = null;
const rename = (): string => {
  tab = Math.random().toString(36).slice(2);
  sessionStorage.setItem(TAB_KEY, tab);
  return tab;
};
export const tabName = (): string => (tab ??= sessionStorage.getItem(TAB_KEY)) ?? rename();

/** How many edits wait here, whoever's: said by a page whose server does not want them. */
export const leftBehind = (): Promise<number> => all<KeptEdit>("edits").then((x) => x.length);

/** What was kept, of this tab and of tabs that are gone; those are this tab's from now on. */
export async function takeUp(): Promise<{ edits: KeptEdit[]; notes: Note[] }> {
  const page = Math.random().toString(36), others = new Set<string>();
  const air = new BroadcastChannel("fst-tabs");
  air.onmessage = ({ data }: MessageEvent<Said>) => {
    if ("ask" in data) { if (data.ask !== page) air.postMessage({ here: tabName() } satisfies Said); }
    else others.add(data.here);
  };
  air.postMessage({ ask: page } satisfies Said);
  const [edits, notes] = await Promise.all([all<KeptEdit>("edits"), all<Note>("notes"), new Promise((r) => setTimeout(r, ANSWERS_MS))]);
  if (others.has(tabName())) rename(); // a copy of a tab that is still open: its edits are that one's
  const free = <T extends { tab: string }>(xs: T[]): T[] => xs.filter((x) => !others.has(x.tab)).map((x) => ({ ...x, tab: tabName() }));
  const mine = { edits: free(edits), notes: free(notes) };
  await Promise.all([...mine.edits.map(keep.put), ...mine.notes.map(keepNote.put)]);
  return mine;
}
