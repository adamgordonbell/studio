/**
 * head-pin.ts — is the head still the one a job started on?
 *
 * Decoding audio and linting are asynchronous, and an edit or a change of composition can land
 * while they run. Such a job pins the head when it starts and asks before it caches what it made.
 * Type-only imports: the head is anything with a document and a scope counter.
 */

import type { DescriptDocument } from "../types.js";

export interface HeadPin {
  /** The document and the sequence scope are both the ones the job started with. */
  current(): boolean;
  /** The scope is; the document may have moved on. Enough for a result that depends only on the
   *  source files. */
  sameScope(): boolean;
}

/** Pin the head as a job starts. `doc` is the document the job works on. */
export function pinHead(L: { rawDoc: DescriptDocument; scopeGen: number }, doc: DescriptDocument = L.rawDoc): HeadPin {
  const gen = L.scopeGen;
  const sameScope = () => L.scopeGen === gen;
  return { sameScope, current: () => L.rawDoc === doc && sameScope() };
}

/** Run `job` on the head as it is now and hand back what it made; `cache` keeps the result only when
 *  the head is still that one, so an edit that landed meanwhile is not overwritten with stale data. */
export async function cacheIfCurrent<T>(L: { rawDoc: DescriptDocument; scopeGen: number }, job: () => Promise<T>, cache: (made: T) => void): Promise<T> {
  const head = pinHead(L);
  const made = await job();
  if (head.current()) cache(made);
  return made;
}

/** Lint the document a job pinned. Decoding the audio came before this and took a while, so the
 *  head may have moved on: its words (`shared`) are this document's only while the head is still the
 *  pinned one, else they are worked out again for this document. `store` (the disk cache, the panel)
 *  takes the result on the same condition, and the caller gets it either way. */
export async function lintPinned<W, R>(
  head: HeadPin,
  job: {
    words: { shared: () => W | null; ofDocument: () => Promise<W>; keep: (words: W) => void };
    lint: (words: W) => Promise<R>;
    store: (result: R) => void;
  },
): Promise<R> {
  let words = head.current() ? job.words.shared() : null;
  if (!words) {
    words = await job.words.ofDocument();
    if (head.current()) job.words.keep(words);
  }
  const result = await job.lint(words);
  if (head.current()) job.store(result);
  return result;
}
