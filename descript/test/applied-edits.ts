/**
 * applied-edits.ts — what `applyEdits` was given and what it made, call by call, for the exact
 * tier's check of every edit (test/setup/app-accepts-edits.ts). test/setup/watch-applied-edits.ts
 * puts `watched` round the function; in the other tiers nothing does, and `made` stays empty.
 */
import { appCheck } from "./app-check.js";
import type { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument } from "../lib/types.js";

export const made: { before: DescriptDocument; after: DescriptDocument; rejecting?: string }[] = [];

/** an unfinished document → the finished one its run of calls began from */
const began = new WeakMap<DescriptDocument, DescriptDocument>();

export const watched = (real: typeof applyEdits): typeof applyEdits => (...args) => {
  const before = began.get(args[0].doc) ?? args[0].doc;
  const result = real(...args);
  if (args[2]?.rebuildLater || args[2]?.anchorsLater) began.set(result.doc, before);
  else made.push({ before, after: result.doc, rejecting: appCheck.rejecting });
  return result;
};
