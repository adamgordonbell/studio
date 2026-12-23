/**
 * apply-context.ts — what one batch of edits hands each of its handlers.
 *
 *   in      the document the batch may write, and how its caller wants it resolved
 *   out     the document resolved on demand, ids for new objects, and what the handler may count
 *           on from the rest of the batch
 *   owns    when the document is resolved again: the first time it is asked for after `stale()`
 *   not     what any edit does
 */
import { DocIds } from "../doc-ids.js";
import { resolveOwn } from "../resolve-project.js";
import type { DescriptDocument, ResolvedProject, SequenceScope } from "../types.js";
import type { PartialRebuildBase } from "./partial-rebuild.js";
import type { SeqWord } from "../text-layer.js";
import type { Edit } from "./types.js";

export interface ApplyCtx {
  /** The document, to be written in place: a clone, or an immer draft. */
  readonly doc: DescriptDocument;
  readonly ids: DocIds;
  /**
   * The document resolved. Its clips are the document's own, so an edit to a clip is seen through
   * it at once; its words are the ones there were when it was resolved. replaceTau leaves it so on
   * purpose: the pieces of a clip take their words from what the media had before the batch cut it,
   * and a batch of hundreds resolves once.
   */
  project(): ResolvedProject;
  /** Clips came, went or changed their words: the next `project()` resolves again. */
  stale(): void;
  /** The sequence has these words now. */
  rebuilt(sequenceMediaRefId: string, words: SeqWord[]): void;
  /** Does something after this edit write this sequence's words, and the texts that come from them? */
  willRebuild(sequenceMediaRefId: string): boolean;
  /** The sequence's words and its tracks' before the batch, where a rebuild may keep some. */
  rebuildBase(sequenceMediaRefId: string): PartialRebuildBase | undefined;
}

export type Handler<T extends Edit["type"]> = (ctx: ApplyCtx, edit: Extract<Edit, { type: T }>) => void;

/** How a batch resolves: `lazyWords` puts off pairing text with timing until something reads it;
 *  `scope` leaves out the twins of a chosen sequence (lib/sequence-twins.ts), so that a lookup by
 *  raw ref never reaches one. */
export interface ResolveOpts { lazyWords: boolean; scope: SequenceScope | undefined }

/** Whole-project work done by applyEdits since the last `resetWorkCounters()` — what a batch
 *  command prints, so per-row recomputation is visible without a profiler. A full resolve
 *  pairs every track's and composition's text with timing; a light one defers that. */
export const workCounters = { applyCalls: 0, fullResolves: 0, lightResolves: 0, transcriptRebuilds: 0 };
export function resetWorkCounters(): void {
  workCounters.applyCalls = workCounters.fullResolves = workCounters.lightResolves = workCounters.transcriptRebuilds = 0;
}

/** The batch's own document resolved, in place. */
export function resolveCounted(doc: DescriptDocument, how: ResolveOpts): ResolvedProject {
  if (how.lazyWords) workCounters.lightResolves++;
  else workCounters.fullResolves++;
  return resolveOwn(doc, how);
}

/** The context of a batch, and `at`, which moves it to the edit with that index. */
export function applyContext(
  /** the document, just resolved */
  start: ResolvedProject,
  edits: readonly Edit[],
  how: ResolveOpts,
  /** what each sequence's rebuild compares with; none for a part of a batch, whose rebuilds are its end's */
  bases?: ReadonlyMap<string, PartialRebuildBase | undefined>,
): { ctx: ApplyCtx; at: (index: number) => void } {
  const { doc } = start;
  let project: ResolvedProject | undefined = start;
  let index = 0;
  // A rebuild that leaves the compositions' texts alone does not write them.
  const lastRebuild = new Map<string, number>();
  edits.forEach((e, i) => { if (e.type === "rebuildSequenceAlignment" && !e.preserveCompText) lastRebuild.set(e.sequenceMediaRefId, i); });
  const ctx: ApplyCtx = {
    doc,
    ids: new DocIds(doc),
    project: () => (project ??= resolveCounted(doc, how)),
    stale: () => { project = undefined; },
    rebuilt(id, words) {
      // After the last edit only the anchors read words, and only the ones just written: a
      // re-resolve is a pass over the whole sequence that applyEdits makes again on its way out.
      const was = index === edits.length - 1 ? project : undefined;
      project = was && { ...was, sequenceWordsById: { ...was.sequenceWordsById, get: (ref) => (ref === id ? words : was.sequenceWordsById.get(ref)) } };
    },
    willRebuild: (id) => !bases || (lastRebuild.get(id) ?? -1) > index,
    rebuildBase: (id) => bases?.get(id),
  };
  return { ctx, at: (i) => { index = i; } };
}
