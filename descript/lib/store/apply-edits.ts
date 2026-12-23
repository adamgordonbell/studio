/**
 * apply-edits.ts — edits applied to a project: which handler each goes to, and what a batch does
 * around them.
 *
 *   in      a resolved project and a list of edits
 *   out     a new resolved project; the one given is never changed
 *   owns    the table of handlers; the order of a batch: anchors saved, edits, anchors re-placed,
 *           the finish (finish.ts); the choice between a clone and a shared draft
 *   not     what any edit does (handlers/), or how anchors are kept (anchors.ts)
 */

// No node:* import: the FST client bundles this module through the edit builders. See A0.
import { produce, setAutoFreeze } from "immer";
import { inheritOpenedAs } from "../project-local-id.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import { reanchorSourceAnchors, rebindSourceAnchors, saveNewAnchors, saveSourceAnchors, type AnchorBatch } from "./anchors.js";
import { applyContext, resolveCounted, workCounters, type Handler, type ResolveOpts } from "./apply-context.js";
import { finishBatch } from "./finish.js";
import * as clips from "./handlers/clips.js";
import * as compositions from "./handlers/compositions.js";
import * as library from "./handlers/library.js";
import * as markersCards from "./handlers/markers-cards.js";
import * as pins from "./handlers/pins.js";
import * as repair from "./handlers/repair.js";
import * as sequence from "./handlers/sequence.js";
import * as trackText from "./handlers/track-text.js";
import { partialRebuildBase, type PartialRebuildBase } from "./partial-rebuild.js";
import type { Edit } from "./types.js";

export { resetWorkCounters, workCounters } from "./apply-context.js";
export { musicLayerSceneId } from "./handlers/pins.js";
export { STRETCH_EPS } from "./handlers/sequence.js";

// immer's produced docs don't need freezing — we re-resolve + diff them, never re-mutate
// the produced object, and freezing the 878 KB doc would cost what we're trying to save.
setAutoFreeze(false);

/** What applies an edit, and what the batch must do for the anchors because of it. */
interface Entry<T extends Edit["type"]> {
  run: Handler<T>;
  /**
   * `adds`: it puts new markers, cards or layers on clips, or says where one goes. `moves`: it
   * cuts or moves clips, so components added earlier in the batch are saved before it.
   */
  anchors?: "adds" | "moves";
}

const HANDLERS: { readonly [T in Edit["type"]]: Entry<T> } = {
  replaceTau: { run: clips.replaceTau, anchors: "moves" },
  moveTaus: { run: clips.moveTaus, anchors: "moves" },
  insertTaus: { run: clips.insertTaus },
  addComposition: { run: compositions.addComposition, anchors: "adds" },
  copyComposition: { run: compositions.copyComposition, anchors: "adds" },
  deleteComposition: { run: compositions.deleteComposition },
  removeCompositionFeatures: { run: compositions.removeCompositionFeatures },
  setMarkers: { run: markersCards.setMarkers, anchors: "adds" },
  setMarkerTexts: { run: markersCards.setMarkerTexts },
  setMarkerAnchors: { run: markersCards.setMarkerAnchors, anchors: "adds" },
  sortCompositionComponents: { run: markersCards.sortCompositionComponents },
  setVideoCardSource: { run: markersCards.setVideoCardSource },
  remintDuplicateEffectIds: { run: repair.remintDuplicateEffectIds },
  remintDuplicateCardLayerIds: { run: repair.remintDuplicateCardLayerIds },
  addAudioPin: { run: pins.addAudioPin, anchors: "adds" },
  addMusicLayer: { run: pins.addMusicLayer, anchors: "adds" },
  addMediaRef: { run: library.addMediaRef },
  addSequence: { run: library.addSequence },
  deleteSequence: { run: library.deleteSequence },
  setTrackWords: { run: trackText.setTrackWords },
  setTrackTrailings: { run: trackText.setTrackTrailings },
  setTranscriptTauText: { run: trackText.setTranscriptTauText },
  rebuildSequenceAlignment: { run: sequence.rebuildSequenceAlignment },
  adjustSequenceDuration: { run: sequence.adjustSequenceDuration },
  stretchCompReferences: { run: sequence.stretchCompReferences },
  setSequenceBreaks: { run: sequence.setSequenceBreaks },
  setSequenceWords: { run: sequence.setSequenceWords },
  setSceneEffects: { run: sequence.setSceneEffects },
};

/** The entry of an edit's own type, which TypeScript cannot follow through an index by a union. */
const entryOf = <T extends Edit["type"]>(edit: Extract<Edit, { type: T }>): Entry<T> => HANDLERS[edit.type] as unknown as Entry<T>;

/** Run the edits on a document that is the batch's own to write. */
function runBatch(doc: DescriptDocument, edits: Edit[], how: ResolveOpts, opts: ApplyOpts): void {
  const start = resolveCounted(doc, how);
  // Anchors are kept by the batch, not by the edit: each one's place in the recording is saved
  // once, before any clip changes, and found again once, after all have. Saved per edit, late
  // anchors ratcheted onto the last clip as a silence pass shrank the timeline under them.
  //
  // `rebuildLater`: this call is a slice that touches only tracks, and the anchors on compositions
  // are the caller's closing call's to keep. `anchorsLater`: a slice of an anchor batch
  // (beginAnchorBatch); `anchorBatch`: the call that closes it, with the anchors saved before slice one.
  let saved = opts.anchorBatch
    ? rebindSourceAnchors(start, opts.anchorBatch.saved)
    : opts.anchorsLater || opts.rebuildLater ? [] : saveSourceAnchors(start);

  // A partial rebuild compares each sequence's track words with their state before the batch, or
  // before the first of the caller's calls when it spread one batch over several.
  const bases = new Map<string, PartialRebuildBase | undefined>(opts.rebuildBases ?? []);
  for (const e of edits) {
    if (e.type !== "rebuildSequenceAlignment" || e.full || bases.has(e.sequenceMediaRefId)) continue;
    const seq = start.sequences.find((s) => s.mediaRef.id === e.sequenceMediaRefId);
    bases.set(e.sequenceMediaRefId, seq ? partialRebuildBase(seq) : undefined);
  }

  const { ctx, at } = applyContext(start, edits, how, !!opts.rebuildLater, bases);
  let unsaved = false;
  edits.forEach((edit, i) => {
    at(i);
    const { run, anchors } = entryOf(edit);
    if (anchors === "moves" && unsaved && !opts.anchorsLater) {
      saved.push(...saveNewAnchors(ctx.project(), saved));
      unsaved = false;
    }
    if (anchors === "adds") unsaved = true;
    run(ctx, edit);
    // a marker given a place is held to that one from here on, not to the one it had
    if (edit.type === "setMarkerAnchors") {
      const given = new Set<unknown>(edit.anchors.map((a) => a.markerId));
      saved = saved.filter((s) => !given.has(s.component.id));
    }
  });

  if (saved.length > 0) reanchorSourceAnchors(ctx.project(), saved);
  finishBatch(doc);
}

type ApplyOpts = {
  share?: boolean;
  rebuildLater?: boolean;
  lazyWords?: boolean;
  rebuildBases?: Map<string, PartialRebuildBase | undefined>;
  /** A slice of an anchor batch (beginAnchorBatch): skip the anchor save and re-place. */
  anchorsLater?: boolean;
  /** The anchor batch's closing call: re-place the anchors it saved, instead of saving now. */
  anchorBatch?: AnchorBatch;
};

/**
 * Apply a list of edits to a resolved project, returning a new ResolvedProject.
 * Pure — the input project is never mutated.
 *
 * Default path: structuredClone the doc, then mutate the clone (independent of the input).
 *
 * `opts.share` path: build the edited doc with immer's `produce`, so every UNCHANGED
 * subtree is shared by reference with `project.doc`. A subsequent `jsondiffpatch.diff`
 * then short-circuits the unchanged parts (its trivial filter skips `left === right`),
 * turning a whole-document diff into a diff of only the touched taus/scenes — the basis
 * of the fast inline-edit commit. The produced doc is
 * deep-equal to the clone-path result; only the reference sharing differs.
 *
 * A handler that copies a part of the document reads it plain first (lib/plain.ts): a clone of a
 * draft throws. test/edit-table.test.ts holds the two paths to the same document for every edit.
 */
export function applyEdits(
  project: ResolvedProject,
  edits: Edit[],
  opts: ApplyOpts = {},
): ResolvedProject {
  if (opts.anchorsLater && opts.anchorBatch) throw new Error("applyEdits: anchorsLater and anchorBatch are exclusive");
  workCounters.applyCalls++;
  // `lazyWords` alone: the same deferred pairing with nothing else skipped, for a caller that
  // plans many edits one after another and reads words only where an edit needs them
  // (the sliver pass: one resolve-pair per scrap was five minutes on a long episode).
  const how: ResolveOpts = { lazyWords: !!(opts.rebuildLater || opts.lazyWords), scope: project.scope };
  let doc: DescriptDocument;
  if (opts.share) {
    // Words are read off the draft's plain values (lib/plain.ts), edits so far included: over
    // the draft itself every read of the ~28k/54k-word alignments is a proxy trap.
    doc = produce(project.doc, (draft) => runBatch(draft as DescriptDocument, edits, how, opts));
  } else {
    doc = structuredClone(project.doc);
    runBatch(doc, edits, how, opts);
  }
  const out = resolveCounted(doc, how);
  inheritOpenedAs(project.doc, out.doc);
  return out;
}
