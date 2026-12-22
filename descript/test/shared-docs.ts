/**
 * shared-docs.ts — documents that several tests read, built once.
 *
 * `kept`: once per worker, for the fixtures many files ask for. In the "shared" vitest project
 * (vitest.config.ts) a worker keeps its modules from file to file, so what one test file built is
 * there for the next. (In the "alone" project a file has its own modules, so it is once per file.)
 * `shared`: once per test file, for what one file makes for its own tests; dropped after it, so two
 * files may use the same key.
 *
 * Every test treats these documents as read-only: `applyEdits` returns a new document on both
 * paths and leaves its input alone (fst-optimistic-cases and fst-commit-handlers-equivalence prove
 * the share path does), and a test that changes a document `structuredClone`s it first. That is
 * checked, not assumed: each document is hashed when it is made, and after each test file
 * (test/setup/shared-docs-unchanged.ts) the ones it asked for are hashed again. A file that changed
 * one fails, and the next file gets a new one.
 */
import { expect } from "vitest";
import { createHash } from "node:crypto";
import type { ResolvedProject } from "../lib/types.js";

/** What is guarded: documents, and anything else a test must not change that JSON can hold. */
type Guarded = unknown[];
const hashDoc = (d: unknown) => createHash("sha1").update(JSON.stringify(d)).digest("hex");

interface Entry { value: unknown; hashes: () => string[]; made: string[] }
const perWorker = new Map<string, Entry>();
const perFile = new Map<string, Entry>();
/** the `kept` keys the test file now running asked for */
const used = new Set<string>();

function once<T>(memo: Map<string, Entry>, key: string, build: () => T, docs: (v: T) => Guarded): T {
  const had = memo.get(key);
  if (had) return had.value as T;
  const value = build();
  const hashes = () => docs(value).map(hashDoc);
  memo.set(key, { value, hashes, made: hashes() });
  return value;
}

/** The same for an async build (a backup is unzipped): the promise is shared. */
function onceAsync<T>(memo: Map<string, Entry>, key: string, build: () => Promise<T>, docs: (v: T) => Guarded): Promise<T> {
  const had = memo.get(key);
  if (had) return had.value as Promise<T>;
  const e: Entry = { value: undefined, hashes: () => [], made: [] };
  memo.set(key, e);
  const value = build().then((x) => {
    e.hashes = () => docs(x).map(hashDoc);
    e.made = e.hashes();
    return x;
  });
  e.value = value;
  return value;
}

/** A resolved project's guard: its document, and how many words each track and composition has (a
 *  test that empties them to make a case changes no document). */
export const project = (p: ResolvedProject): unknown[] => [p.doc, [...p.tracks.map((t) => [t.alignment.length, t.formattedWords.length]), ...p.sequences.map((s) => s.formattedWords.length), ...p.compositions.map((c) => c.formattedWords.length)]];

/** `build()` once per test file under `key`; `docs` names the documents in it to guard. */
export const shared = <T>(key: string, build: () => T, docs: (v: T) => Guarded): T => once(perFile, key, build, docs);
export const sharedAsync = <T>(key: string, build: () => Promise<T>, docs: (v: T) => Guarded): Promise<T> => onceAsync(perFile, key, build, docs);

/** `build()` once per worker under `key`, which no other fixture may use. */
export const kept = <T>(key: string, build: () => T, docs: (v: T) => Guarded): T => (used.add(key), once(perWorker, key, build, docs));
export const keptAsync = <T>(key: string, build: () => Promise<T>, docs: (v: T) => Guarded): Promise<T> => (used.add(key), onceAsync(perWorker, key, build, docs));

const isChanged = (e: Entry): boolean => e.hashes().join() !== e.made.join();

/** After a test file: none of the documents it asked for has changed. */
export function checkSharedDocs(): void {
  const keptChanged = [...used].filter((k) => perWorker.has(k) && isChanged(perWorker.get(k)!));
  const changed = [...keptChanged, ...[...perFile].filter(([, e]) => isChanged(e)).map(([k]) => k)];
  for (const k of keptChanged) perWorker.delete(k); // the next file in this worker must not get it
  used.clear();
  perFile.clear();
  expect(changed, "these shared documents were changed by a test in this file: structuredClone before changing one").toEqual([]);
}
