/**
 * apply-edits.ts — Pure function that applies edit descriptions to a Descript project.
 *
 * Phase 1: replaceTau and addComposition edit types.
 */

// No node:* import: the FST client bundles this module through the edit builders. See A0.
import { asRef, plus } from "../clock-types.js";
import { produce, setAutoFreeze } from "immer";
import { plainOf } from "../plain.js";
import type { ResolvedProject, SequenceScope, Tau, Composition, CardBoundaryComponent, MarkerComponent, FormattedWord, DescriptDocument, PinScene, PinComponent, SceneBase, TrackComponent, AlignmentWord, Effect, TextAttribute } from "../types.js";
import { isMarkerComponent } from "../types.js";
import { rawStandIns, trackWordsToRaw, type CompWord, type RefWords, type TrackWord } from "../text-layer.js";
import { compClipWords } from "../comp-words.js";
import { applySetSequenceBreaks } from "../sequence-breaks.js";
import { applySetSequenceWords } from "../sequence-words.js";
import { fillVideoCardLayers, videoCardLayer, defaultVideoScene } from "../script-convert.js";
import { makeTau, makeTrack, saveSourceAnchors, reanchorSourceAnchors, rebindSourceAnchors, restoreComponentOrder, resolveProject, invalidateAlignment, type SavedSourceAnchor } from "../doc-helpers.js";
import { inheritOpenedAs } from "../project-local-id.js";
import { sequenceCiters } from "../sequence-twins.js";

/** Set for the duration of an `applyEdits(.., { rebuildLater: true })` call: every resolve in
 *  it defers the text/timing pairing (resolveProject `lazyWords`), since the caller's batch
 *  reads only track structure until its one rebuild. */
let LAZY_WORDS = false;
/** Set for the duration of an `applyEdits` call on a project resolved with a sequence scope
 *  (lib/sequence-twins.ts): every resolve in it, the handlers' and the result, keeps that scope,
 *  so a cascade or a lookup by raw ref never reaches a twin of the chosen sequence. */
let SCOPE: SequenceScope | undefined;
function resolve(doc: DescriptDocument): ResolvedProject {
  if (LAZY_WORDS) workCounters.lightResolves++;
  else workCounters.fullResolves++;
  return resolveProject(doc, { lazyWords: LAZY_WORDS, scope: SCOPE });
}

/** Whole-project work done by applyEdits since the last `resetWorkCounters()` — what a batch
 *  command prints, so per-row recomputation is visible without a profiler. A full resolve
 *  pairs every track's and composition's text with timing; a light one defers that. */
export const workCounters = { applyCalls: 0, fullResolves: 0, lightResolves: 0, transcriptRebuilds: 0 };
export function resetWorkCounters(): void {
  workCounters.applyCalls = workCounters.fullResolves = workCounters.lightResolves = workCounters.transcriptRebuilds = 0;
}

import { refLookup } from "../app-clips.js";
import { clipIndex, findOrderViolations, type OrderedTrack } from "../component-order.js";
import { resolvedAlignmentForSequence, resolvedAlignmentForTrack, subtractTauTextByAlignment } from "../refresh-composition.js";
import { wordsInSpan, wordSliceIndex } from "../word-slice.js";
import { keptByPieces } from "../clip-piece.js";
import { attributesOfPiece } from "../text-attributes.js";
import { holdsRecordedText, isActiveAudioTau } from "../coordinate-clock.js";
import { copyName } from "../copy-composition-edits.js";
import { requireComposition } from "../pick-comp.js";
import { formattedWordsForTrack, rollUpTracks, rollupTracksOf, trackClipWords } from "../resolve-formatted-words.js";
import { normalizeWord, renderFormattedWords, pairTextWithAlignment } from "../text/formatted-word.js";
import { sliceFormattedWords, wordsToAlignment } from "../text/resolve-formatted-words.js";
import { ALL_SCENES, documentScenes } from "../doc-scenes.js";
import { DocIds, deterministicId, uniqueId } from "../doc-ids.js";
import { eachEffect } from "../effects.js";
import { eachCardLayer, cardVideoSourceProblem, videoSceneIndex } from "../card-layers.js";
import { clipsCiting, mediaWords, refreshClips } from "./clip-text.js";
import { rebuildSequenceFromTracks, partialRebuildBase, type PartialRebuildBase } from "./sequence-alignment.js";
import type { Edit, TauSpec, MarkerSpec, CardBoundarySpec, StoredAround, StoredTrailing } from "./types.js";

// immer's produced docs don't need freezing — we re-resolve + diff them, never re-mutate
// the produced object, and freezing the 878 KB doc would cost what we're trying to save.
setAutoFreeze(false);

/** Run the edit list against an already-owned resolved project (mutating its doc).
 *
 *  A handler that re-resolves to hand fresh pointers to the NEXT edit is pure waste
 *  after the LAST edit — `applyEdits` re-resolves the settled doc on the way out on
 *  both paths (share: from the finalized produce output; clone: line ~128). So the
 *  terminal edit skips its own re-resolve (`isLast`), returning the project whose
 *  `.doc` is already mutated. On a full-episode redact the trailing rebuild's
 *  re-resolve is a whole-sequence pass that nothing reads. */
function applyEditList(resolved: ResolvedProject, edits: Edit[], rebuildLater = false, givenBases?: Map<string, PartialRebuildBase | undefined>, anchors?: AnchorBatch | "later"): ResolvedProject {
  // Marker/card re-anchoring is a BATCH operation: save every anchor's source
  // position once, before any tau surgery, and re-place them once after the
  // whole list settles. Doing it per-replaceTau (the old behaviour) re-saved
  // from progressively-shrunk timelines, ratcheting late anchors onto the last
  // tau on silence passes. Saved anchors are live refs into
  // the doc, so they survive the re-resolves individual handlers do.
  // rebuildLater: this call is one slice of a caller's batch that touches only track taus —
  // anchors live on composition timelines, which the caller's final (ordinary) call covers.
  // anchors "later": a slice of a caller's anchor batch (beginAnchorBatch) — no save, no re-place;
  // an AnchorBatch: the batch's closing call, which re-places the anchors saved before slice one.
  const savedAnchors = anchors === "later" || (rebuildLater && !anchors)
    ? []
    : anchors
      ? rebindSourceAnchors(resolved, anchors.saved)
      : saveSourceAnchors(resolved);

  // Partial rebuilds diff each sequence's track words against their state before the batch.
  // `givenBases`: a caller that spread one batch over several applyEdits calls (rebuildLater)
  // hands in the bases it captured before its first call.
  const rebuildBases = new Map<string, PartialRebuildBase | undefined>(givenBases ?? []);
  for (const e of edits) {
    if (e.type !== "rebuildSequenceAlignment" || e.full || rebuildBases.has(e.sequenceMediaRefId)) continue;
    const seq = resolved.sequences.find((s) => s.mediaRef.id === e.sequenceMediaRefId);
    rebuildBases.set(e.sequenceMediaRefId, seq ? partialRebuildBase(seq) : undefined);
  }

  const ids = new DocIds(resolved.doc);
  for (let ei = 0; ei < edits.length; ei++) {
    const edit = edits[ei];
    const isLast = ei === edits.length - 1;
    switch (edit.type) {
      case "replaceTau": {
        // Lookahead: a FULL rebuildSequenceAlignment later in this batch re-derives
        // everything a track-tau cascade would (combined alignment + comp text), so
        // the cascade — the expensive part of a track replaceTau — is pure waste for
        // the redact/restore pairs and the redact-bleeds batch. Collect the sequences
        // with a pending full rebuild; applyReplaceTau skips its cascade when every
        // sequence containing the edited track is covered. preserveCompText rebuilds
        // do NOT count (they leave comp text alone; the cascade wouldn't be redundant).
        // rebuildLater: the CALLER owes a full rebuild of every sequence after its own batch
        // of applyEdits calls (the spread batch), so every sequence counts as pending.
        const pendingRebuilds = new Set<string>(rebuildLater ? resolved.sequences.map((sq) => sq.mediaRef.id) : []);
        for (let j = ei + 1; j < edits.length; j++) {
          const later = edits[j];
          if (later.type === "rebuildSequenceAlignment" && !later.preserveCompText) {
            pendingRebuilds.add(later.sequenceMediaRefId);
          }
        }
        resolved = applyReplaceTau(resolved, edit, ids, pendingRebuilds);
        break;
      }
      case "addComposition":
        resolved = applyAddComposition(resolved, edit, ids);
        break;
      case "remintDuplicateEffectIds":
        resolved = applyRemintDuplicateEffectIds(resolved, edit, ids);
        break;
      case "remintDuplicateCardLayerIds":
        resolved = applyRemintDuplicateCardLayerIds(resolved, edit, ids);
        break;
      case "setVideoCardSource":
        resolved = applySetVideoCardSource(resolved, edit, ids);
        break;
      case "sortCompositionComponents":
        resolved = applySortCompositionComponents(resolved, edit);
        break;
      case "setMarkers":
        resolved = applySetMarkers(resolved, edit, ids);
        break;
      case "setMarkerTexts":
        resolved = applySetMarkerTexts(resolved, edit);
        break;
      case "setSceneEffects":
        resolved = applySetSceneEffects(resolved, edit);
        break;
      case "setTranscriptTauText":
        resolved = applySetTranscriptTauText(resolved, edit);
        break;
      case "setSequenceBreaks":
        resolved = applySetSequenceBreaks(resolved, edit, resolve);
        break;
      case "setSequenceWords":
        resolved = applySetSequenceWords(resolved, edit, resolve);
        break;
      case "copyComposition":
        resolved = applyCopyComposition(resolved, edit, ids);
        break;
      case "deleteComposition":
        resolved = applyDeleteComposition(resolved, edit, ids);
        break;
      case "rebuildSequenceAlignment":
        resolved = applyRebuildSequenceAlignment(resolved, edit, isLast, edit.full ? undefined : rebuildBases.get(edit.sequenceMediaRefId));
        break;
      case "setTrackWords":
        resolved = applySetTrackWords(resolved, edit);
        break;
      case "setTrackTrailings":
        resolved = applySetTrackTrailings(resolved, edit);
        break;
      case "stretchCompReferences":
        resolved = applyStretchCompReferences(resolved, edit);
        break;
      case "removeCompositionFeatures":
        resolved = applyRemoveCompositionFeatures(resolved, edit);
        break;
      case "adjustSequenceDuration":
        resolved = applyAdjustSequenceDuration(resolved, edit);
        break;
      case "addAudioPin":
        resolved = applyAddAudioPin(resolved, edit, ids);
        break;
      case "addMusicLayer":
        resolved = applyAddMusicLayer(resolved, edit, ids);
        break;
      case "addMediaRef":
        resolved = applyAddMediaRef(resolved, edit, ids);
        break;
      case "addSequence":
        resolved = applyAddSequence(resolved, edit, ids);
        break;
      case "deleteSequence":
        resolved = applyDeleteSequence(resolved, edit, ids);
        break;
      case "moveTaus":
        resolved = applyMoveTaus(resolved, edit);
        break;
      case "insertTaus":
        resolved = applyInsertTaus(resolved, edit, ids);
        break;
      case "setMarkerAnchors":
        resolved = applySetMarkerAnchors(resolved, edit);
        break;
    }
  }

  // Re-place all anchors once, against the final taus (post-cascade/rebuild),
  // in source coordinates so they map through any removed intervals.
  if (savedAnchors.length > 0) {
    reanchorSourceAnchors(resolved, savedAnchors);
  }
  // An explicit marker placement is the point of its edit: the batch re-place above put those
  // markers back where they were, so apply them again on top.
  for (const edit of edits) {
    if (edit.type === "setMarkerAnchors") resolved = applySetMarkerAnchors(resolved, edit);
  }

  return resolved;
}

/**
 * An anchor batch — the composition-side twin of `rebuildLater`. A caller that applies one
 * logical batch of clip edits as several applyEdits calls (each planned on the previous one's
 * output, like the sliver pass) would otherwise save and re-place every marker/card anchor per
 * call: a walk pairing every clip's words, most of each call's cost on a long episode, and a
 * per-slice re-place the single-call form of the same batch never does.
 *
 *   const anchors = beginAnchorBatch(project);              // save once, before slice one
 *   cur = applyEdits(cur, slice, { anchorsLater: true });   // per slice: tau surgery only
 *   cur = applyEdits(cur, last, { anchorBatch: anchors });  // re-place once (`last` may be [])
 *
 * Between those calls anchors are left where they were — some on clips a slice removed — so
 * the intermediate documents are for planning, not for saving. Slices must not add, remove or
 * reorder anchor components (markers, cards: setMarkers, sortCompositionComponents, …); the
 * close finds each saved component again by position and throws if it moved.
 */
export interface AnchorBatch { readonly saved: readonly SavedSourceAnchor[] }
export function beginAnchorBatch(project: ResolvedProject): AnchorBatch {
  return { saved: saveSourceAnchors(project) };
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
 * NOTE: `share` assumes immer-safe handlers — the FST ops (replaceTau, with its sequence
 * cascade, and rebuildSequenceAlignment). The `copyComposition` handler does
 * `structuredClone` of a node, which is unsafe on an immer draft; it is not an FST edit
 * and must not be issued with `share: true`. The equivalence fuzz suite guards this.
 */
export function applyEdits(
  project: ResolvedProject,
  edits: Edit[],
  opts?: ApplyOpts,
): ResolvedProject {
  if (opts?.anchorsLater && opts.anchorBatch) throw new Error("applyEdits: anchorsLater and anchorBatch are exclusive");
  workCounters.applyCalls++;
  const prevLazy = LAZY_WORDS;
  const prevScope = SCOPE;
  // `lazyWords` alone: the same deferred pairing with nothing else skipped, for a caller that
  // plans many edits one after another and reads words only where an edit needs them
  // (the sliver pass: one resolve-pair per scrap was five minutes on a long episode).
  LAZY_WORDS = !!(opts?.rebuildLater || opts?.lazyWords);
  SCOPE = project.scope;
  try {
    const out = applyEditsInner(project, edits, opts);
    inheritOpenedAs(project.doc, out.doc);
    return out;
  } finally {
    LAZY_WORDS = prevLazy;
    SCOPE = prevScope;
  }
}

function applyEditsInner(
  project: ResolvedProject,
  edits: Edit[],
  opts?: ApplyOpts,
): ResolvedProject {
  const anchors = opts?.anchorBatch ?? (opts?.anchorsLater ? "later" : undefined);
  if (opts?.share) {
    const editedDoc = produce(project.doc, (draft) => {
      // Mutate through the draft; handlers re-resolve against it as needed. No return
      // value (immer records the draft mutations and finalizes a shared result).
      //
      // Words are read off the draft's plain values (lib/plain.ts), edits so far included: over
      // the draft itself every read of the ~28k/54k-word alignments is a proxy trap.
      applyEditList(resolve(draft as DescriptDocument), edits, opts.rebuildLater, opts.rebuildBases, anchors);
      ensureCompositionStartCards(draft as DescriptDocument); // Descript card invariant
    });
    return resolve(editedDoc);
  }

  const doc = structuredClone(project.doc);
  // Re-resolve after clone so pointers are into the clone
  const resolved = applyEditList(resolve(doc), edits, opts?.rebuildLater, opts?.rebuildBases, anchors);
  ensureCompositionStartCards(resolved.doc); // Descript card invariant
  // Final re-resolve ensures a clean return value regardless of which
  // handlers skipped their own resolveProject call.
  return resolve(resolved.doc);
}

// ─── replaceTau ─────────────────────────────────────────────────────────────

/**
 * The text addComposition gives an audio tau spec (the build's clips): the spec's own text, or its
 * formatted words rendered, then the paragraph rule (`continuesAsParagraph` drops the trailing
 * "\n", a paragraph-ending clip gets one) and `prependText`. Exported so a clip spliced into an
 * existing comp from a build plan (`descript swap`) carries exactly the text a rebuild would.
 */
export function buildSpecText(project: ResolvedProject, spec: TauSpec): string {
  // Derive text from formatted words when not provided by the caller.
  // sliceFormattedWords + renderFormattedWords produces properly formatted text
  // that matches the underlying alignment (no drift).
  const words = spec.mediaRefId ? mediaWords(project, spec.mediaRefId) : [];
  let text: string;
  if (spec.text) {
    text = spec.text;
    validateText(text, words, spec.offset!, spec.duration!);
  } else if (words.length > 0) {
    const sliced = sliceFormattedWords(words, spec.offset!, spec.duration!);
    text = sliced.length > 0 ? renderFormattedWords(sliced) : "\n";
  } else {
    throw new Error("addComposition: audio tau spec must include text or have formatted words");
  }

  if (spec.continuesAsParagraph && text.endsWith("\n")) {
    text = text.slice(0, -1);
  } else if (!spec.continuesAsParagraph && !text.endsWith("\n")) {
    // Paragraph-ending tau whose derived text lost its trailing newline:
    // the speaker-change `\n` in the formatted words sits on a word that was
    // cut from the draft (e.g. the host's kept line ends before the cut tail that
    // carried the boundary). Without it, a following different-speaker tau
    // renders inside the same block. Force the break the draft segment implies.
    text = text.replace(/[ \t]+$/, "") + "\n";
  }
  if (spec.prependText) {
    text = spec.prependText + text;
  }
  return text;
}

/**
 * The highlights each piece keeps, as the app's own steps leave them: a trim moves the clip's
 * edges in one step, and each split cuts one end off what is left (lib/text-attributes.ts).
 * `textOf` is the clip's text over another span.
 */
function attributesOfPieces(clip: Tau, specs: TauSpec[], texts: string[], trim: boolean | undefined, textOf: (span: TauSpec) => string): TextAttribute[][] {
  const a = clip.audioSegment;
  const isPiece = (s: TauSpec) => !!a?.mediaRefId && s.mediaRefId === a.mediaRefId && s.offset !== undefined && s.duration !== undefined;
  const pieces = specs.filter(isPiece);
  if (!a || !clip.text?.attributes?.length || pieces.length === 0) return specs.map(() => []);
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  const span = (from: number, to: number): TauSpec => ({ mediaRefId: a.mediaRefId, offset: from, duration: to - from });
  let whole: Tau["text"] = clip.text;
  let end = a.offset + a.duration;
  if (trim) {
    const from = Math.min(...pieces.map((s) => s.offset!)), to = Math.max(...pieces.map((s) => s.offset! + s.duration!));
    const string = textOf(span(from, to));
    whole = { string, attributes: attributesOfPiece(whole, string, near(to, end) ? "end" : "start") };
    end = to;
  }
  return specs.map((spec, i) => {
    if (!isPiece(spec)) return [];
    const rest = near(spec.offset! + spec.duration!, end) ? texts[i] : textOf(span(spec.offset!, Math.max(end, spec.offset! + spec.duration!)));
    const left = { string: rest, attributes: attributesOfPiece(whole, rest, "end") };
    return attributesOfPiece(left, spec.text ?? texts[i], "start");
  });
}

function applyReplaceTau(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "replaceTau" }>,
  ids: DocIds,
  pendingRebuilds?: Set<string>,
): ResolvedProject {
  const { doc } = project;

  // Find the tau anywhere in the project
  const found = findTau(project, edit.tauId);
  if (!found) {
    throw new Error(`replaceTau: tau ${edit.tauId} not found`);
  }

  const { taus, index, location } = found;
  const originalTau = taus[index];

  // Look up pre-computed formattedWords for validation and text carving
  const from = carveSourceForTau(project, found, originalTau);
  const containerWords = from.refWords;

  // Carve original text across new specs when text is omitted
  const carvedTexts = carveText(from, originalTau, edit.newTaus, rawAlignmentFor(project, originalTau));

  // What each piece keeps of the clip, where its spec does not say (lib/clip-piece.ts)
  const kept = keptByPieces(originalTau, edit.newTaus, edit.trim);
  const attributes = attributesOfPieces(originalTau, edit.newTaus, carvedTexts, edit.trim, (span) => carveText(from, originalTau, [span], rawAlignmentFor(project, originalTau))[0]);

  // Build new taus from specs
  const newTaus: Tau[] = edit.newTaus.map((spec, i) => {
    if (spec.offset === undefined || spec.duration === undefined) {
      throw new Error("replaceTau: offset and duration are required");
    }
    const text = spec.text ?? carvedTexts[i];
    if (spec.text !== undefined) {
      validateText(spec.text, containerWords, spec.offset, spec.duration);
    }

    const tau = makeTau({
      text,
      mediaRefId: spec.mediaRefId,
      offset: spec.offset,
      duration: spec.duration,
      speed: spec.speed,
      gain: spec.gain,
      suppressAutoMerge: spec.suppressAutoMerge,
      effects: spec.effects ?? kept[i].effects,
    });

    tau.text.attributes = attributes[i];
    if (spec.isBlocked) tau.isBlocked = true;
    const keep = {
      channels: spec.channels ?? kept[i].channels,
      audioFades: spec.audioFades ?? kept[i].audioFades,
      videoFades: spec.videoFades ?? kept[i].videoFades,
    };
    if (spec.ignoreAlignment ?? kept[i].ignoreAlignment) tau.ignoreAlignment = true;
    if (keep.channels) tau.audioSegment!.channels = keep.channels;
    if (Object.keys(keep.audioFades ?? {}).length > 0) tau.audioSegment!.audioFades = keep.audioFades;
    if (Object.keys(keep.videoFades ?? {}).length > 0) tau.audioSegment!.videoFades = keep.videoFades;
    if (spec.defaultSpeakerId) tau.defaultSpeaker = { speakerId: spec.defaultSpeakerId };
    if (spec.clip) {
      // the clip as it was: every field but id, text and span (an undo's re-join), in the order
      // it had them (id and text first, as every clip has them)
      const { attributes = [], audioSegment, ...rest } = structuredClone(spec.clip);
      const text = { ...tau.text, attributes };
      const seg = audioSegment ? { ...audioSegment, offset: tau.audioSegment!.offset, duration: spec.duration } : tau.audioSegment;
      const ordered: Record<string, unknown> = { id: tau.id, text };
      for (const k of Object.keys(spec.clip)) {
        if (k === "id" || k === "attributes") continue;
        ordered[k] = k === "audioSegment" ? seg : (rest as Record<string, unknown>)[k];
      }
      for (const k of Object.keys(tau)) if (!(k in ordered)) ordered[k] = (tau as unknown as Record<string, unknown>)[k];
      for (const k of Object.keys(tau)) delete (tau as unknown as Record<string, unknown>)[k];
      Object.assign(tau, ordered);
    }

    // First new tau reuses original ID for marker stability. Later pieces (a mid-clip cut /
    // range-delete splits one tau into 2+) get a DETERMINISTIC id seeded off the original id
    // and the piece index — not makeTau's randomUUID — so an independent re-apply of the same
    // edit (the client's optimistic apply vs the server's authoritative apply) mints identical
    // ids and the two docs hash-equal (the tripwire confirm, R4).
    //
    // Salted where a piece of an earlier split still has the id (lib/doc-ids.ts).
    tau.id = i === 0 ? originalTau.id : ids.mint(originalTau.id + "|piece" + i);

    return tau;
  });

  giveRepeatedEffectsNewIds(doc, originalTau, newTaus);

  // Splice new taus into position. Marker/card re-anchoring is handled once for
  // the whole batch in applyEditList (save before, reanchor after) — doing it
  // here per-splice re-saved from shrinking timelines and ratcheted late anchors
  // onto the last tau on silence passes.
  taus.splice(index, 1, ...newTaus);
  if (newTaus.length === 0) ids.release(originalTau.id);

  // Track cascade: if tau was on a sequenceScene, refresh compositions.
  // Skipped when every sequence containing this track has a FULL
  // rebuildSequenceAlignment pending later in the batch — that rebuild
  // re-derives the combined alignment and every comp tau's text from the
  // spliced track timeline, so cascading here would do the same work twice
  // (~2s per redact on a full episode). The rebuild reads the track taus
  // through the same array object this splice just mutated, so it sees the
  // new timeline without a re-resolve.
  let cascaded = false;
  if (location.type === "sequenceScene") {
    const covered =
      pendingRebuilds &&
      project.sequences
        .filter((s) => s.tracks.some((t) => t.mediaRef.id === location.mediaRefId))
        .every((s) => pendingRebuilds.has(s.mediaRef.id));
    if (!covered) {
      cascadeTrackEdit(project, location.mediaRefId);
      cascaded = true;
    }
  }

  invalidateAlignment(doc);
  // Track-tau cascade changes alignment/compositions — must re-resolve.
  // Composition-tau edits (and cascade-skipped track edits, whose pending
  // rebuild reads the mutated tau array directly) only splice taus visible
  // through existing pointers — skip re-resolve.
  if (cascaded) {
    return resolve(doc);
  }
  return project;
}

/**
 * No two effects may share an id (lib/effects.ts). The pieces of a clip come with the clip's
 * effects, ids and all (a clip inserted beside another may bring that one's): the first to have an id keeps it, and an effect whose id an earlier piece
 * or any other clip of the document has gets a new one, seeded so that every apply of the same
 * edit mints the same.
 */
function giveRepeatedEffectsNewIds(doc: DescriptDocument, original: Tau | undefined, newTaus: Tau[]): void {
  if (!newTaus.some((t) => t.audioSegment?.effects?.length)) return;
  const own = new Set<unknown>();
  if (original) eachEffect(original, "", (e) => own.add(e));
  const taken = new Set<string>();
  const { compositions, transcripts, sequenceScenes, pinScenes } = doc;
  eachEffect({ compositions, transcripts, sequenceScenes, pinScenes }, "", (e) => {
    if (e.id && !own.has(e)) taken.add(e.id);
  });
  for (const tau of newTaus) {
    const a = tau.audioSegment;
    if (!a?.effects?.length) continue;
    // copies: a piece's effects may be the very objects the clip (or the edit) holds, and through
    // JSON, as the fades are: a shared apply hands out proxies, which structuredClone refuses
    a.effects = (JSON.parse(JSON.stringify(a.effects)) as Effect[]).map((e) => {
      if (e.id && taken.has(e.id)) {
        e.id = uniqueId(`${tau.id}|effect|${e.id}`, taken);
      } else if (e.id) taken.add(e.id);
      return e;
    });
  }
}

// ─── moveTaus ───────────────────────────────────────────────────────────────

/** Reorder composition clips in place. The moved taus keep their ids, so the commit diff
 *  sees the same objects at new positions; anchors are re-placed by the batch reanchor
 *  (source coordinates), which also restores component order. */
function applyMoveTaus(
  project: ResolvedProject,
  edit: { type: "moveTaus"; tauIds: string[]; beforeTauId: string | null },
): ResolvedProject {
  if (edit.tauIds.length === 0) throw new Error("moveTaus: no taus to move");
  if (new Set(edit.tauIds).size !== edit.tauIds.length) throw new Error("moveTaus: a tau is listed twice");
  const rc = project.compositions.find((c) => c.composition.timeline.superTau.taus.some((t) => t.id === edit.tauIds[0]));
  if (!rc) throw new Error(`moveTaus: tau ${edit.tauIds[0]} is not in any composition`);
  const taus = rc.composition.timeline.superTau.taus;
  const byId = new Map(taus.map((t) => [t.id, t]));
  const moving = edit.tauIds.map((id) => {
    const t = byId.get(id);
    if (!t) throw new Error(`moveTaus: tau ${id} is not in composition "${rc.composition.name}"`);
    return t;
  });
  if (edit.beforeTauId !== null) {
    if (!byId.has(edit.beforeTauId)) throw new Error(`moveTaus: target tau ${edit.beforeTauId} is not in composition "${rc.composition.name}"`);
    if (edit.tauIds.includes(edit.beforeTauId)) throw new Error("moveTaus: the target is one of the moved taus");
  }
  const lifted = new Set(edit.tauIds);
  const rest = taus.filter((t) => !lifted.has(t.id));
  const at = edit.beforeTauId === null ? rest.length : rest.findIndex((t) => t.id === edit.beforeTauId);
  rest.splice(at, 0, ...moving);
  taus.splice(0, taus.length, ...rest);
  invalidateAlignment(project.doc);
  // Comp start times and paired words shift with the order — re-resolve.
  return resolve(project.doc);
}

// ─── insertTaus ─────────────────────────────────────────────────────────────

/** New composition clips after an anchor tau. The anchor is the carving context only (its ref's
 *  words); it is not modified. */
function applyInsertTaus(
  project: ResolvedProject,
  edit: { type: "insertTaus"; afterTauId: string; newTaus: TauSpec[] },
  ids: DocIds,
): ResolvedProject {
  const found = findTau(project, edit.afterTauId);
  if (!found) throw new Error(`insertTaus: tau ${edit.afterTauId} not found`);
  if (found.location.type !== "composition") throw new Error("insertTaus: only composition clips can be inserted");
  const { taus, index } = found;
  const anchor = taus[index];
  const carved = carveText(carveSourceForTau(project, found, anchor), anchor, edit.newTaus, rawAlignmentFor(project, anchor));
  const inserted = edit.newTaus.map((spec, i) => {
    if (spec.offset === undefined || spec.duration === undefined) throw new Error("insertTaus: offset and duration are required");
    if (spec.mediaRefId && spec.mediaRefId !== anchor.audioSegment?.mediaRefId) throw new Error("insertTaus: a new clip must play from the anchor's media");
    const tau = makeTau({ text: spec.text ?? carved[i], mediaRefId: spec.mediaRefId, offset: spec.offset, duration: spec.duration, speed: spec.speed, gain: spec.gain, suppressAutoMerge: spec.suppressAutoMerge, effects: spec.effects });
    tau.id = ids.mint(anchor.id + "|insert" + i);
    return tau;
  });
  giveRepeatedEffectsNewIds(project.doc, undefined, inserted);
  taus.splice(index + 1, 0, ...inserted);
  invalidateAlignment(project.doc);
  return resolve(project.doc);
}

// ─── setMarkerAnchors ───────────────────────────────────────────────────────

function applySetMarkerAnchors(
  project: ResolvedProject,
  edit: { type: "setMarkerAnchors"; compositionId: string; anchors: { markerId: string; tauId: string; location: number }[] },
): ResolvedProject {
  const comp = (project.doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkerAnchors: composition ${edit.compositionId} not found`);
  const live = new Set((comp.timeline?.superTau?.taus ?? []).map((t) => t.id));
  const markers = new Map((comp.timeline?.noAudioTrack?.components ?? []).filter(isMarkerComponent).map((m) => [m.id, m]));
  for (const a of edit.anchors) {
    const m = markers.get(a.markerId);
    if (!m) throw new Error(`setMarkerAnchors: marker ${a.markerId} not in composition "${comp.name}"`);
    if (!live.has(a.tauId)) throw new Error(`setMarkerAnchors: tau ${a.tauId} not in composition "${comp.name}"`);
    m.tauAnchor = { tauId: a.tauId, location: a.location };
  }
  restoreComponentOrder(comp, refLookup(project.doc));
  return project;
}

// ─── addComposition ─────────────────────────────────────────────────────────

function applyAddComposition(
  project: ResolvedProject,
  edit: { type: "addComposition"; name: string; specs: TauSpec[]; registerInFolder?: boolean; addCardBoundary?: boolean; markers?: MarkerSpec[]; cardBoundaries?: CardBoundarySpec[]; videoMetadata?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number }; sequenceSceneId?: string },
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;

  const existingNames = new Set((doc.compositions || []).map(c => c.name));
  if (existingNames.has(edit.name)) {
    throw new Error(`addComposition: composition "${edit.name}" already exists`);
  }

  const taus: Tau[] = edit.specs.map((spec) => {
    // Text-only tau (script clip or unmatched narration) — no audioSegment
    if (spec.duration === undefined || spec.offset === undefined) {
      const text = spec.text ?? "\n";
      const tau: Tau = {
        id: ids.fresh(),
        text: { string: text, attributes: [] },
        ignoreAlignment: false,
        isBlocked: spec.isBlocked ?? false,
        isScriptClip: spec.isScriptClip ?? false,
      };
      if (spec.defaultSpeakerId) {
        tau.defaultSpeaker = { speakerId: spec.defaultSpeakerId };
      }
      return tau;
    }

    const text = buildSpecText(project, spec);

    return makeTau({
      text,
      mediaRefId: spec.mediaRefId,
      offset: spec.offset,
      duration: spec.duration,
      speed: spec.speed,
      gain: spec.gain,
      suppressAutoMerge: spec.suppressAutoMerge,
    });
  });

  // Build card boundary components
  const cardComponents: CardBoundaryComponent[] = [];
  const cardTauIds = new Set<string>();

  // Card boundaries at specific tau indices (from markers/headings).
  // Strictly increasing sortTiebreaker, same as markers below: Descript's
  // component-order validator treats an exact (tau, location, offset,
  // tiebreaker) tie as unorderable → DocumentInvalidError. Distinct taus at
  // build time can COLLAPSE onto one tau later (silence-trim reanchor
  // end-fallback), and only the tiebreaker keeps them orderable then.
  if (edit.cardBoundaries) {
    let cardTiebreaker = 0.002;
    for (const cb of edit.cardBoundaries) {
      const idx = Math.min(cb.tauIndex, taus.length - 1);
      if (idx >= 0 && !cardTauIds.has(taus[idx].id)) {
        cardTauIds.add(taus[idx].id);
        cardComponents.push(makeCardBoundaryComponent(taus[idx].id, cardTiebreaker, ids.fresh));
        cardTiebreaker += 0.001;
      }
    }
  }

  // Ensure card at start (Descript requires >= 1 per composition)
  if (edit.addCardBoundary && taus.length > 0 && !cardTauIds.has(taus[0].id)) {
    cardComponents.unshift(makeCardBoundaryComponent(taus[0].id, 0.001, ids.fresh));
  }

  // Build marker components with strictly increasing sortTiebreaker.
  // Descript requires components on the same tau to have distinct tiebreakers
  // (see 76768.js lines 209-213: bumps tiebreaker when <= previous).
  const markerComponents: MarkerComponent[] = [];
  if (edit.markers) {
    let markerTiebreaker = 0.003;
    for (const ms of edit.markers) {
      const idx = Math.min(ms.tauIndex, taus.length - 1);
      if (idx >= 0) {
        markerComponents.push({
          type: "markerComponent",
          id: ids.fresh(),
          offsetFromBaseTime: 0,
          offsetFromAnchor: 0,
          tauAnchor: { tauId: taus[idx].id, location: 0 },
          sortTiebreaker: markerTiebreaker,
          isBlocked: false,
          baseType: "trackComponent",
          shortName: "component",
          text: ms.text,
        });
        markerTiebreaker += 0.001;
      }
    }
  }

  const videoMetadata = edit.videoMetadata;

  const composition: Composition = {
    id: ids.fresh(),
    name: edit.name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    suppressRoomtone: false,
    type: "composition",
    changedSinceLastPublish: false,
    isVideo: !!videoMetadata,
    ...(videoMetadata ? { videoMetadata } : {}),
    timeline: {
      id: ids.fresh(),
      superTau: {
        id: ids.fresh(),
        type: "superTau",
        taus,
        effects: [],
        gain: 1,
        pan: 0,
      },
      noAudioTrack: makeTrack("noAudioTrack", markerComponents),
      LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
      cards: makeTrack("cardTrack", cardComponents),
    },
  };

  // A video composition renders picture only through its cards' layers; without them
  // Descript plays the audio over black. Point every card at the camera's track scene.
  if (videoMetadata) {
    const scene = (edit.sequenceSceneId ? (doc.sequenceScenes ?? []).find((s) => s.id === edit.sequenceSceneId) : undefined) ?? defaultVideoScene(doc);
    const sceneId = edit.sequenceSceneId ?? scene?.id;
    if (sceneId) fillVideoCardLayers(composition, sceneId, { source: scene?.videoMetadata, mintId: ids.fresh });
  }

  doc.compositions = doc.compositions || [];
  doc.compositions.push(composition);

  // Register in folder for sidebar visibility
  if (edit.registerInFolder && doc.rootCompositionFolder) {
    doc.rootCompositionFolder.items = doc.rootCompositionFolder.items || [];
    doc.rootCompositionFolder.items.push({ id: composition.id, type: "composition" });
  }

  invalidateAlignment(doc);
  return resolve(doc);
}

// ─── setSceneEffects ─────────────────────────────────────────────────────────

function applySetSceneEffects(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "setSceneEffects" }>,
): ResolvedProject {
  const { doc } = project;
  const scenes = doc.sequenceScenes || [];
  const scene = scenes.find((s) => s.id === edit.sceneId);
  if (!scene) {
    throw new Error(`setSceneEffects: scene ${edit.sceneId} not found`);
  }
  scene.effects = edit.effects;
  // Effects mutation doesn't change resolved structure — skip re-resolve.
  return project;
}

function applySetTranscriptTauText(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "setTranscriptTauText" }>,
): ResolvedProject {
  for (const tr of project.doc.transcripts ?? []) {
    const taus = tr.timeline?.superTau?.taus ?? [];
    const i = taus.findIndex((t) => t.id === edit.tauId);
    if (i < 0) continue;
    taus[i] = { ...taus[i], text: { ...taus[i].text, string: edit.text } };
    return resolve(project.doc);
  }
  throw new Error(`setTranscriptTauText: transcript tau ${edit.tauId} not found`);
}

// ─── copyComposition ─────────────────────────────────────────────────────────

/** The pin scenes a scene plays, by its `pins` track, and the ones those play in turn. */
function pinnedSceneIds(doc: DescriptDocument, scene: SceneBase): Set<string> {
  const ids = new Set<string>();
  const queue: SceneBase[] = [scene];
  for (let s = queue.pop(); s; s = queue.pop()) {
    for (const c of s.timeline.pins?.components ?? []) {
      const id = (c as PinComponent).sceneId as string | undefined;
      if (!id || ids.has(id)) continue;
      ids.add(id);
      const pinned = (doc.pinScenes ?? []).find((p) => p.id === id);
      if (pinned) queue.push(pinned);
    }
  }
  return ids;
}

function applyCopyComposition(
  project: ResolvedProject,
  edit: { type: "copyComposition"; sourceCompositionName: string; newName?: string },
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const compositions = doc.compositions || [];

  const source = requireComposition(compositions, edit.sourceCompositionName);

  const newName = edit.newName || copyName(source);

  // Deep clone. On the share path `source` is an immer draft Proxy — structuredClone can't
  // clone a Proxy, so `plainOf` first. On the clone path
  // `source` is already plain and this is a no-op.
  const plain = <T extends object>(v: T): T => structuredClone(plainOf(v));
  const copy: Composition = plain(source);
  copy.name = newName;

  // The layers pinned to it come too, each its own scene: a copy that played the original's
  // scenes would change with them, and lose them when the original goes.
  const layers: PinScene[] = [];
  for (const id of pinnedSceneIds(doc, source)) {
    const layer = (doc.pinScenes ?? []).find((s) => s.id === id);
    if (layer) layers.push(plain(layer));
  }
  ids.renewCopy([copy], layers);
  if (layers.length > 0) (doc.pinScenes ??= []).push(...layers);

  // Add to document
  doc.compositions = doc.compositions || [];
  doc.compositions.push(copy);

  // Register in folder for sidebar visibility
  if (doc.rootCompositionFolder) {
    doc.rootCompositionFolder.items = doc.rootCompositionFolder.items || [];
    doc.rootCompositionFolder.items.push({ id: copy.id, type: "composition" });
  }

  invalidateAlignment(doc);
  return resolve(doc);
}

// ─── deleteComposition ──────────────────────────────────────────────────────

/** The pin scenes that nothing plays once composition `compositionId` is gone. One another
 *  composition plays stays: copies made before 2026-12-22 play their original's layers. */
export function layersOnlyOn(doc: DescriptDocument, compositionId: string): Set<string> {
  const target = (doc.compositions ?? []).find((c) => c.id === compositionId);
  if (!target) return new Set();
  const gone = pinnedSceneIds(doc, target);
  if (gone.size === 0) return gone;
  const keep = (id: string | undefined) => {
    const pin = id && gone.has(id) ? doc.pinScenes?.find((p) => p.id === id) : undefined;
    if (!pin) return;
    for (const played of [pin.id, ...pinnedSceneIds(doc, pin)]) gone.delete(played);
  };
  for (const { scene } of documentScenes(doc, ALL_SCENES)) {
    if (scene.id === compositionId || gone.has(scene.id)) continue;
    for (const id of pinnedSceneIds(doc, scene)) keep(id);
    eachCardLayer(scene, "", (layer) => keep(layer.sourceSceneId)); // a card can show a layer's scene
  }
  // an id no pin scene has is nothing to remove
  const there = new Set((doc.pinScenes ?? []).map((p) => p.id));
  return new Set([...gone].filter((id) => there.has(id)));
}

function dropFolderEntry(folder: unknown, id: string): void {
  const f = folder as { items?: { id?: string; type?: string }[] } | undefined;
  if (!Array.isArray(f?.items)) return;
  if (f.items.some((it) => it.id === id)) f.items = f.items.filter((it) => it.id !== id);
  for (const it of f.items) dropFolderEntry(it, id);
}

function applyDeleteComposition(
  project: ResolvedProject,
  edit: { type: "deleteComposition"; compositionId?: string; compositionName?: string },
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  if (!doc.compositions || doc.compositions.length === 0) {
    throw new Error("deleteComposition: no compositions in document");
  }

  const target = edit.compositionId
    ? doc.compositions.find(c => c.id === edit.compositionId)
    : doc.compositions.find(c => c.name === edit.compositionName);
  if (!target) {
    throw new Error(
      `deleteComposition: not found (${edit.compositionId ?? edit.compositionName})`,
    );
  }

  const gone = layersOnlyOn(doc, target.id);
  doc.compositions = doc.compositions.filter(c => c.id !== target.id);
  if (gone.size > 0) doc.pinScenes = doc.pinScenes!.filter((s) => !gone.has(s.id));
  // Copies made before 2026-09-26 have card layers that name the composition they were copied from.
  // Such a layer is its own composition's; the track scene it shows stays as it was.
  for (const { scene } of documentScenes(doc, ["composition", "pin"])) {
    eachCardLayer(scene, "", (layer) => { if (layer.sourceSceneId === target.id) layer.sourceSceneId = scene.id; });
  }

  // Drop the folder entry, in whichever folder it is: an entry naming no composition is a
  // reference to nothing, which the app rejects.
  for (const root of [doc.rootFolder, doc.rootCompositionFolder]) dropFolderEntry(root, target.id);
  ids.reread();

  invalidateAlignment(doc);
  return resolve(doc);
}

// ─── removeCompositionFeatures ──────────────────────────────────────────────

/**
 * Re-id every effect object sharing `effectId` except the first one found.
 *
 * Document order decides which survives, so the outcome is deterministic and the ORIGINAL
 * keeps its id — anything referencing that effect by id still resolves, and only the
 * accidental copies move. Walks the whole document rather than the compositions list
 * because effects hang off taus, scenes and compositions alike.
 */
function applyRemintDuplicateEffectIds(
  project: ResolvedProject,
  edit: { type: "remintDuplicateEffectIds"; effectId: string },
  ids: DocIds,
): ResolvedProject {
  let seen = 0;
  eachEffect(project.doc, "doc", (effect) => {
    if (effect.id !== edit.effectId) return;
    seen++;
    if (seen > 1) effect.id = ids.fresh();
  });
  if (seen < 2) {
    throw new Error(
      `remintDuplicateEffectIds: effect id ${edit.effectId} occurs ${seen}× — nothing to repair (re-run the lint against current state)`,
    );
  }
  // Id-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

/** Re-id every card layer sharing `layerId` except the first one found — as
 *  applyRemintDuplicateEffectIds, for "Multiple cardLayer objects with the same id". */
function applyRemintDuplicateCardLayerIds(
  project: ResolvedProject,
  edit: { type: "remintDuplicateCardLayerIds"; layerId: string },
  ids: DocIds,
): ResolvedProject {
  let seen = 0;
  eachCardLayer(project.doc, "doc", (layer) => {
    if (layer.id !== edit.layerId) return;
    seen++;
    if (seen > 1) layer.id = ids.fresh();
  });
  if (seen < 2) {
    throw new Error(
      `remintDuplicateCardLayerIds: card layer id ${edit.layerId} occurs ${seen}× — nothing to repair (re-run the lint against current state)`,
    );
  }
  return project;
}

/**
 * Give a video composition's card a picture sourced from the composition itself (see
 * cardVideoSourceProblem for the ways a card ends up without one). Least surgery first: a
 * visible layer that already shows a video scene but names another composition is re-pointed
 * (the pre-2026-09-26 copy bug — keeps the UI's framing effects), a self-sourced layer aimed at
 * a scene with no video is re-targeted, and only a card with nothing usable gets a fresh
 * full-frame layer. Random ids are fine: this runs on the server-side `lint --fix` path only.
 */
function applySetVideoCardSource(
  project: ResolvedProject,
  edit: { type: "setVideoCardSource"; compositionId: string; cardId: string; sequenceSceneId: string },
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setVideoCardSource: composition ${edit.compositionId} not found`);
  const card = (comp.timeline?.cards?.components ?? []).find((c) => (c as CardBoundaryComponent).id === edit.cardId) as
    | CardBoundaryComponent
    | undefined;
  if (!card) throw new Error(`setVideoCardSource: card ${edit.cardId} not in composition "${comp.name}"`);
  const videoScenes = videoSceneIndex(doc);
  const scene = videoScenes.get(edit.sequenceSceneId);
  if (!scene) throw new Error(`setVideoCardSource: scene ${edit.sequenceSceneId} is not a video scene`);

  const layers = (card.layers ??= []);
  const visible = layers.filter((l) => !l.isHidden);
  const foreign = visible.find((l) => l.sourceSceneId !== comp.id && videoScenes.has(l.sequenceSceneId));
  const misaimed = visible.find((l) => l.sourceSceneId === comp.id && !videoScenes.has(l.sequenceSceneId));
  if (foreign) {
    foreign.sourceSceneId = comp.id;
  } else if (misaimed) {
    misaimed.sequenceSceneId = scene.id;
  } else {
    layers.push(videoCardLayer(comp.id, scene.id, { source: scene.videoMetadata, canvas: comp.videoMetadata, mintId: ids.fresh }));
  }
  const still = cardVideoSourceProblem(comp, card, videoScenes);
  if (still) throw new Error(`setVideoCardSource: card ${edit.cardId} still has ${still}`);
  // Layer-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

/**
 * Put one anchor track back into Descript's component order — the comp-components-unordered
 * fix. `restoreComponentOrder` is the same pass the re-anchor batch ends with, so a repaired
 * document and a freshly edited one agree on what "ordered" means. Anchors are untouched:
 * cards and markers are paired by anchor tau (never by index), so sorting the two tracks
 * independently keeps them paired.
 */
function applySortCompositionComponents(
  project: ResolvedProject,
  edit: { type: "sortCompositionComponents"; compositionId: string; track: OrderedTrack },
): ResolvedProject {
  const comp = (project.doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`sortCompositionComponents: composition ${edit.compositionId} not found`);
  const track = comp.timeline?.[edit.track];
  if (!track) throw new Error(`sortCompositionComponents: composition "${comp.name}" has no ${edit.track} track`);
  restoreComponentOrder(comp, refLookup(project.doc), [edit.track]);
  const still = findOrderViolations(track.components, clipIndex(comp, refLookup(project.doc)));
  if (still.length > 0) {
    const v = still[0];
    throw new Error(
      `sortCompositionComponents: "${comp.name}" ${edit.track} still unordered at [${v.index - 1}→${v.index}] ` +
        `(tau ${v.prev.idx} loc ${v.prev.loc} off ${v.prev.off} tb ${v.prev.tb} vs tau ${v.cur.idx} loc ${v.cur.loc} off ${v.cur.off} tb ${v.cur.tb})`,
    );
  }
  // Component-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

/**
 * Replace a composition's whole marker set.
 *
 * Non-marker components on the noAudioTrack are KEPT (nothing else is known to live
 * there today, but dropping unknown components because this operation does not
 * understand them is how a feature nobody tested silently disappears).
 *
 * Tiebreakers restart at build's 0.003 and step by 0.001 — Descript's component-order
 * validator treats an exact (tau, location, offset, tiebreaker) tie as unorderable and
 * raises DocumentInvalidError, and two headings CAN legitimately land on one tau.
 */
function applySetMarkers(
  project: ResolvedProject,
  edit: { type: "setMarkers"; compositionId: string; markers: { tauId: string; text: string }[] },
  ids: DocIds,
): ResolvedProject {
  const comp = (project.doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkers: composition ${edit.compositionId} not found`);
  const live = new Set((comp.timeline?.superTau?.taus ?? []).map((t) => t.id));
  const orphan = edit.markers.filter((m) => !live.has(m.tauId));
  if (orphan.length > 0) {
    throw new Error(
      `setMarkers: ${orphan.length} marker(s) anchored to tau(s) not in composition ${edit.compositionId} — re-dump and rebuild the heading file`,
    );
  }
  const track = comp.timeline?.noAudioTrack;
  if (!track) throw new Error(`setMarkers: composition ${edit.compositionId} has no noAudioTrack`);
  const kept = (track.components ?? []).filter((c) => !isMarkerComponent(c));
  let tiebreaker = 0.003;
  const fresh: MarkerComponent[] = edit.markers.map((m) => {
    const component: MarkerComponent = {
      type: "markerComponent",
      id: ids.fresh(),
      offsetFromBaseTime: 0,
      offsetFromAnchor: 0,
      tauAnchor: { tauId: m.tauId, location: 0 },
      sortTiebreaker: tiebreaker,
      isBlocked: false,
      baseType: "trackComponent",
      shortName: "component",
      text: m.text,
    };
    tiebreaker += 0.001;
    return component;
  });
  track.components = [...kept, ...fresh];
  // Component-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

/**
 * Relabel heading markers. Text-only: `tauAnchor`, `sortTiebreaker` and every other
 * component field are left alone, so Descript's component-order validator sees exactly
 * the ordering it saw before (a tie there is a DocumentInvalidError — see the
 * tiebreaker note in applyAddComposition).
 */
function applySetMarkerTexts(
  project: ResolvedProject,
  edit: { type: "setMarkerTexts"; compositionId: string; texts: { id: string; text: string }[] },
): ResolvedProject {
  const comp = (project.doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkerTexts: composition ${edit.compositionId} not found`);
  const byId = new Map(edit.texts.map((t) => [t.id, t.text]));
  let hit = 0;
  for (const c of comp.timeline?.noAudioTrack?.components ?? []) {
    if (!isMarkerComponent(c)) continue;
    const next = byId.get(c.id);
    if (next == null) continue;
    c.text = next;
    hit++;
  }
  if (hit !== byId.size) {
    throw new Error(`setMarkerTexts: matched ${hit} of ${byId.size} marker id(s) in composition ${edit.compositionId}`);
  }
  // Label-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

function applyRemoveCompositionFeatures(
  project: ResolvedProject,
  edit: { type: "removeCompositionFeatures"; compositionId: string; features: string[] },
): ResolvedProject {
  const comp = (project.doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) {
    throw new Error(`removeCompositionFeatures: composition ${edit.compositionId} not found`);
  }
  const features = comp.features;
  if (!features) return project;
  for (const f of edit.features) delete features[f];
  if (Object.keys(features).length === 0) delete comp.features;
  // Metadata-only mutation — resolved structure unchanged, skip re-resolve.
  return project;
}

// ─── rebuildSequenceAlignment ───────────────────────────────────────────────

/**
 * Rebuild the four parallel structures of a combined sequence consistently
 * from per-track data, applying cross-talk dedup. Use this when recovery has
 * to add words back to the combined alignment that were missing — e.g. when
 * Descript's original merger suppressed cross-talk during a corrupt-word
 * window. validity-and-drift.md is the full reference for the invariant.
 *
 * Delegates the four-structure write to `rebuildSequenceFromTracks`
 * (lib/store/sequence-alignment.ts) — the only sanctioned site for direct
 * write of `combinedRef.voiceover.metadata.alignment`.
 */
function applyRebuildSequenceAlignment(
  project: ResolvedProject,
  edit: { type: "rebuildSequenceAlignment"; sequenceMediaRefId: string; preserveCompText?: boolean; spans?: [number, number][]; storedTrailing?: StoredTrailing[]; storedAround?: StoredAround[] },
  isLast = false,
  base?: PartialRebuildBase,
): ResolvedProject {
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) {
    throw new Error(`rebuildSequenceAlignment: sequence ${edit.sequenceMediaRefId} not found`);
  }
  if (seq.tracks.length === 0) {
    throw new Error(`rebuildSequenceAlignment: sequence has no tracks`);
  }

  workCounters.transcriptRebuilds++;
  rebuildSequenceFromTracks(project, seq, { preserveCompText: edit.preserveCompText, base, spans: edit.spans, storedTrailing: edit.storedTrailing, storedAround: edit.storedAround });

  invalidateAlignment(project.doc);
  // Terminal rebuild: skip the re-resolve — applyEdits re-resolves the settled doc.
  if (isLast) return project;
  return resolve(project.doc);
}

// ─── adjustSequenceDuration ─────────────────────────────────────────────────

/** Stretch the sequence's length metadata after a length-changing scene edit
 *  (spread). The scenes themselves already carry the new length (sum of taus);
 *  this updates the two places that cache it: the sequence mediaRef's
 *  audio.duration and the combined transcript's timeline tau. */
function applyAdjustSequenceDuration(
  project: ResolvedProject,
  edit: { type: "adjustSequenceDuration"; sequenceMediaRefId: string; deltaSeconds: number },
): ResolvedProject {
  const seq = project.sequences.find((s) => s.mediaRef.id === edit.sequenceMediaRefId);
  if (!seq) throw new Error(`adjustSequenceDuration: sequence ${edit.sequenceMediaRefId} not found`);
  if (seq.mediaRef.audio) seq.mediaRef.audio.duration += edit.deltaSeconds;
  for (const tau of seq.transcript?.timeline?.superTau?.taus ?? []) {
    const a = tau.audioSegment;
    if (a?.mediaRefId === edit.sequenceMediaRefId && a.duration != null) {
      a.duration += edit.deltaSeconds;
      break; // the combined transcript is a single full-length tau
    }
  }
  return project;
}

// ─── addAudioPin ────────────────────────────────────────────────────────────

/**
 * Add an audio-only pinned layer. MIRRORS THE APP, field for field:
 *
 *   - the pin scene: the shape of the app-made scenes in two real
 *     projects — `{name, videoMetadata?, gain, pan, isMuted,
 *     isSoloed, timeline:{superTau + the five anchor tracks}, effects:[], suppressRoomtone, id,
 *     type:"pin"}` — with gain/pan/mute/videoMetadata copied from the anchor composition the way
 *     the app's insert does (chunk-5007/57164.js `sU` → 31526.js `HG`). Effects are NOT copied:
 *     copying the composition's effect objects would duplicate their ids (doc-duplicate-effect-id).
 *   - the clip: a media tau (3566.js `L8` audioSegment) with `channels: "audio"` — the flag that
 *     makes a clip of a video file audio-only (`WF`: `channels !== "audio"` is the video test).
 *     Its text is the alignment slice for the span (the app's sequence-as-pin path copies real
 *     taus with their text, 88023.js), so the tau pairs under `lJ` if pin scenes are checked.
 *   - the component: the app-made `sceneComponent` on the composition's `pins` track, anchored at
 *     `location: 0` of the tau, `offsetFromBaseTime: 0`, no `endAnchor` (the layer runs for the
 *     scene's own length, as `sU` inserts it), `sortTiebreaker: 1` then the shared component-order
 *     pass so the pins track stays in Descript's order. No `layerOrder` is written: the app-made
 *     compositions with pins carry none (the default order applies).
 *   - the scene goes in `doc.pinScenes` only — no folder registration (98313.js `je` returns early
 *     for a Pin).
 *
 * Every id is seeded off (anchor tau, ref, span): the same edit re-applied mints the
 * same scene id, which is refused — the guard against laying the donor twice.
 */
function applyAddAudioPin(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "addAudioPin" }>,
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`addAudioPin: composition ${edit.compositionId} not found`);
  const anchor = comp.timeline.superTau.taus.find((t) => t.id === edit.anchorTauId);
  if (!anchor) throw new Error(`addAudioPin: anchor tau ${edit.anchorTauId} is not in composition "${comp.name}"`);
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === edit.mediaRefId);
  if (!ref) throw new Error(`addAudioPin: mediaRef ${edit.mediaRefId} not found`);
  if (!ref.audio) throw new Error(`addAudioPin: mediaRef ${edit.mediaRefId} has no audio`);
  if (!(edit.duration > 0) || !(edit.offset >= 0)) throw new Error(`addAudioPin: bad span ${edit.offset}+${edit.duration}`);
  if (edit.offset + edit.duration > ref.audio.duration + 1e-3) {
    throw new Error(
      `addAudioPin: span ${edit.offset.toFixed(3)}–${(edit.offset + edit.duration).toFixed(3)} runs past the media (${ref.audio.duration.toFixed(3)} s)`,
    );
  }

  const seed = `${edit.anchorTauId}|audio-pin|${edit.mediaRefId}|${edit.offset.toFixed(4)}|${edit.duration.toFixed(4)}`;
  const id = (tag: string) => ids.mint(seed + "|" + tag);
  if (ids.has(deterministicId(seed + "|scene"))) {
    throw new Error(`addAudioPin: this pin already exists (same anchor, media and span) — applied once already?`);
  }
  const sceneId = id("scene");

  // Text = the alignment slice for the span, rendered like any tau text; a span with no words
  // gets the app's single-space default (3566/39203 SPACE), which pairs with an empty slice.
  const words = mediaWords(project, edit.mediaRefId);
  const sliced = sliceFormattedWords(words, edit.offset, edit.duration);
  const text = sliced.length > 0 ? renderFormattedWords(sliced) : " ";

  const fade = edit.fade ?? 0;
  const tau: Tau = {
    id: id("tau"),
    text: { string: text, attributes: [] },
    audioSegment: {
      mediaRefId: edit.mediaRefId,
      offset: asRef(edit.offset),
      duration: edit.duration,
      gain: edit.gain ?? 1,
      suppressAutoMerge: false,
      speed: 1,
      effects: [],
      channels: "audio",
      ...(fade > 0 ? { audioFades: { fadeInDuration: -fade, fadeInShape: 0, fadeOutDuration: -fade, fadeOutShape: 0 } } : {}),
    },
    ignoreAlignment: false,
    isBlocked: false,
    isScriptClip: false,
  };

  const track = (type: string, tag: string): TrackComponent => ({ type, id: id(tag), components: [] });
  const scene: PinScene = {
    name: edit.name ?? ref.displayName ?? ref.name ?? "New Pin",
    ...(comp.videoMetadata ? { videoMetadata: { ...comp.videoMetadata } } : {}),
    gain: comp.gain ?? 1,
    pan: comp.pan ?? 0,
    isMuted: false,
    isSoloed: false,
    timeline: {
      id: id("timeline"),
      superTau: { id: id("supertau"), type: "superTau", taus: [tau], effects: [], gain: 1, pan: 0 },
      noAudioTrack: track("noAudioTrack", "noAudioTrack"),
      LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
      pins: track("pinsTrack", "pins"),
      cues: track("cueTrack", "cues"),
      cards: track("cardTrack", "cards"),
    },
    effects: [],
    suppressRoomtone: comp.suppressRoomtone ?? false,
    id: sceneId,
    type: "pin",
  };

  const component: PinComponent = {
    type: "sceneComponent",
    id: id("component"),
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId: anchor.id, location: 0 },
    sortTiebreaker: 1,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    sceneId,
  };

  insertPin(doc, comp, scene, component, () => track("pinsTrack", "comp-pins"), "addAudioPin");
  // Pins are not part of the resolved model; the composition's taus are untouched — no re-resolve.
  return project;
}

/** Shared tail of the pin edits: push the component onto the composition's pins track, put the
 *  track back in Descript's order, refuse if it still isn't, and register the scene. */
function insertPin(
  doc: DescriptDocument,
  comp: Composition,
  scene: PinScene,
  component: PinComponent,
  makePinsTrack: () => TrackComponent,
  label: string,
): void {
  const pins = (comp.timeline.pins ??= makePinsTrack());
  (pins.components ??= []).push(component);
  restoreComponentOrder(comp, refLookup(doc), ["pins"]);
  const still = findOrderViolations(pins.components, clipIndex(comp, refLookup(doc)));
  if (still.length > 0) throw new Error(`${label}: pins track of "${comp.name}" is unordered after insert (index ${still[0].index})`);
  (doc.pinScenes ??= []).push(scene);
  invalidateAlignment(doc);
}

// ─── addMusicLayer ──────────────────────────────────────────────────────────

/**
 * A music layer, field for field as today's app writes a WAV dropped on the timeline (2026-10-23,
 * test/fixtures/music-layer/app-made-layer.slim.json):
 *
 *   - scene: `{name, gain:1, pan:0, isMuted, isSoloed, timeline:{id, superTau(ONE tau),
 *     noAudioTrack, LEGACY_voiceoverMetadataTrack(temp:vo-meta-track), pins, cards}, effects:[],
 *     suppressRoomtone:false, id, type:"pin"}` — no cues track, no channels flag on the clip
 *     (a WAV has no picture). `videoMetadata` is copied from the composition when it has one, the
 *     addAudioPin rule (the captured comp was audio-only, so the capture can't confirm or refute it).
 *   - clip: `{id, text:{string:"", attributes:[]}, audioSegment:{mediaRefId, offset, duration, gain,
 *     suppressAutoMerge:false, speed:1, effects:[volume?], audioFades?:{fadeInDuration,
 *     fadeOutDuration}}, ignoreAlignment:false, isBlocked:false}`. Fades are POSITIVE seconds with
 *     no shape fields; the text is the ref's alignment slice, "" when it has none (music).
 *   - volume automation: `{id, type:"volume", isDisabled:false, keyframes:[{offset, value}]}` —
 *     offset = seconds of the RECORDING (the clip's offset plus the time into the clip; the edit's
 *     own keyframes count from the clip's start), value = linear multiplier.
 *   - component: `sceneComponent` anchored at `{tauId, location}` (character index) with the
 *     signed `offsetFromBaseTime` nudge and `endAnchor: endOfComposition`; sortTiebreaker comes
 *     from the shared component-order pass (the app writes a wall-clock value; ours must be
 *     deterministic).
 */
function applyAddMusicLayer(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "addMusicLayer" }>,
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const L = "addMusicLayer";
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`${L}: composition ${edit.compositionId} not found`);
  const anchor = comp.timeline.superTau.taus.find((t) => t.id === edit.anchorTauId);
  if (!anchor) throw new Error(`${L}: anchor tau ${edit.anchorTauId} is not in composition "${comp.name}"`);
  const textLen = anchor.text?.string?.length ?? 0;
  if (!Number.isInteger(edit.location) || edit.location < 0 || edit.location > textLen) {
    throw new Error(`${L}: location ${edit.location} is not an integer caret in the anchor tau's text (0–${textLen})`);
  }
  if (!Number.isFinite(edit.offsetFromBaseTime)) throw new Error(`${L}: offsetFromBaseTime must be a number`);
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === edit.mediaRefId);
  if (!ref) throw new Error(`${L}: mediaRef ${edit.mediaRefId} not found`);
  if (!ref.audio) throw new Error(`${L}: mediaRef ${edit.mediaRefId} has no audio`);
  if (!(edit.duration > 0) || !(edit.offset >= 0)) throw new Error(`${L}: bad span ${edit.offset}+${edit.duration}`);
  if (edit.offset + edit.duration > ref.audio.duration + 1e-3) {
    throw new Error(`${L}: span ${edit.offset.toFixed(3)}–${(edit.offset + edit.duration).toFixed(3)} runs past the media (${ref.audio.duration.toFixed(3)} s)`);
  }
  const fadeIn = edit.fadeIn ?? 0, fadeOut = edit.fadeOut ?? 0;
  if (!(fadeIn >= 0) || !(fadeOut >= 0) || fadeIn + fadeOut > edit.duration + 1e-6) {
    throw new Error(`${L}: fades ${fadeIn}+${fadeOut} s don't fit the ${edit.duration.toFixed(3)} s clip`);
  }
  for (const k of edit.keyframes ?? []) {
    if (!(k.offset >= 0) || k.offset > edit.duration + 1e-6 || !(k.value >= 0)) {
      throw new Error(`${L}: keyframe {offset:${k.offset}, value:${k.value}} is outside the clip or negative`);
    }
  }

  const seed = musicLayerSeed(edit);
  const id = (tag: string) => ids.mint(seed + "|" + tag);
  if (ids.has(musicLayerSceneId(edit))) {
    throw new Error(`${L}: this layer already exists (same anchor, nudge, media and span) — applied once already?`);
  }
  const sceneId = id("scene");

  const words = mediaWords(project, edit.mediaRefId);
  const sliced = sliceFormattedWords(words, edit.offset, edit.duration);
  const text = sliced.length > 0 ? renderFormattedWords(sliced) : "";

  const effects: unknown[] = [];
  if ((edit.keyframes ?? []).length > 0) {
    const keyframes = [...edit.keyframes!].sort((a, b) => a.offset - b.offset).map((k) => ({ offset: edit.offset + k.offset, value: k.value }));
    effects.push({ id: id("volume"), type: "volume", keyframes, isDisabled: false });
  }
  const tau = {
    id: id("tau"),
    text: { string: text, attributes: [] },
    audioSegment: {
      mediaRefId: edit.mediaRefId,
      offset: edit.offset,
      duration: edit.duration,
      gain: edit.gain ?? 1,
      suppressAutoMerge: false,
      speed: 1,
      effects,
      ...(fadeIn > 0 || fadeOut > 0 ? { audioFades: { fadeInDuration: fadeIn, fadeOutDuration: fadeOut } } : {}),
    },
    ignoreAlignment: false,
    isBlocked: false,
  } as unknown as Tau;

  const track = (type: string, tag: string): TrackComponent => ({ type, id: id(tag), components: [] });
  const scene: PinScene = {
    name: edit.name ?? (ref.displayName ?? ref.name ?? "Music").replace(/\.[^.]+$/, ""),
    ...(comp.videoMetadata ? { videoMetadata: { ...comp.videoMetadata } } : {}),
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    timeline: {
      id: id("timeline"),
      superTau: { id: id("supertau"), type: "superTau", taus: [tau], effects: [], gain: 1, pan: 0 },
      noAudioTrack: track("noAudioTrack", "noAudioTrack"),
      LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
      pins: track("pinsTrack", "pins"),
      cards: track("cardTrack", "cards"),
    },
    effects: [],
    suppressRoomtone: false,
    id: sceneId,
    type: "pin",
  };

  const component: PinComponent = {
    type: "sceneComponent",
    id: id("component"),
    offsetFromBaseTime: edit.offsetFromBaseTime,
    offsetFromAnchor: 0,
    tauAnchor: { tauId: anchor.id, location: edit.location },
    sortTiebreaker: 1,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    sceneId,
    endAnchor: { type: "endOfComposition" },
  };

  insertPin(doc, comp, scene, component, () => track("pinsTrack", "comp-pins"), L);
  return project;
}

function musicLayerSeed(edit: Extract<Edit, { type: "addMusicLayer" }>): string {
  return `${edit.anchorTauId}|music|${edit.location}|${edit.offsetFromBaseTime.toFixed(4)}|${edit.mediaRefId}|${edit.offset.toFixed(4)}|${edit.duration.toFixed(4)}|${edit.seed ?? ""}`;
}

/** The PinScene id an `addMusicLayer` edit mints — for finding the layer it made. */
export function musicLayerSceneId(edit: Extract<Edit, { type: "addMusicLayer" }>): string {
  return deterministicId(musicLayerSeed(edit) + "|scene");
}

// ─── addMediaRef ────────────────────────────────────────────────────────────

/** Register a media file (+ its per-file transcript scene) as given — see the Edit's doc — but for
 *  an id some other object has (a clip's, say), which is replaced.
 *  The payload is copied, never aliased, so the edit object stays reusable. Re-resolves: the new
 *  ref must be visible to the edits that follow it in the batch (`mediaRefById`). */
function applyAddMediaRef(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "addMediaRef" }>,
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const id = edit.mediaRef.id;
  if (ids.has(id)) throw new Error(`addMediaRef: mediaRef ${id} already exists`);
  if (edit.transcript && ids.has(edit.transcript.id)) throw new Error(`addMediaRef: transcript ${edit.transcript.id} already exists`);
  const { mediaRef, transcript } = JSON.parse(JSON.stringify({ mediaRef: edit.mediaRef, transcript: edit.transcript })) as Pick<typeof edit, "mediaRef" | "transcript">;
  ids.adopt({ mediaLibrary: { mediaRefs: [mediaRef] }, transcripts: transcript ? [transcript] : [] });
  doc.mediaLibrary.mediaRefs.push(mediaRef);
  const fileFolder = doc.rootMediaFileFolder as { items?: unknown[] } | undefined;
  if (fileFolder) (fileFolder.items ??= []).push({ id, type: "media_reference" });
  if (transcript) {
    const t = transcript;
    if (t.transcriptVoiceoverRefId !== id) throw new Error(`addMediaRef: transcript ${t.id} points at ${t.transcriptVoiceoverRefId}, not ${id}`);
    (doc.transcripts ??= []).push(t);
    const mediaFolder = doc.rootMediaFolder as { items?: unknown[] } | undefined;
    if (mediaFolder) (mediaFolder.items ??= []).push(t.id);
  }
  return resolve(doc);
}

// ─── addSequence ────────────────────────────────────────────────────────────

/** Register a new sequence (track scenes, combined ref, combined transcript) as given — see the
 *  Edit's doc — but for an id some other object has (a clip's, say), which is replaced. The payload is copied, never aliased. Re-resolves: the following
 *  `rebuildSequenceAlignment` must find the new sequence. */
function applyAddSequence(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "addSequence" }>,
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  for (const id of [...edit.scenes.map((s) => s.id), edit.mediaRef.id, edit.transcript.id]) {
    if (ids.has(id)) throw new Error(`addSequence: id ${id} already exists`);
  }
  const refIds = new Set(doc.mediaLibrary.mediaRefs.map((r) => r.id));
  for (const s of edit.scenes) {
    for (const t of s.timeline.superTau.taus) {
      const m = t.audioSegment?.mediaRefId;
      if (m && !refIds.has(m)) throw new Error(`addSequence: track "${s.name ?? s.id}" plays media ref ${m}, which is not in the library`);
    }
  }
  if (edit.transcript.transcriptVoiceoverRefId !== edit.mediaRef.id) {
    throw new Error(`addSequence: transcript ${edit.transcript.id} points at ${edit.transcript.transcriptVoiceoverRefId}, not ${edit.mediaRef.id}`);
  }
  const { scenes, mediaRef, transcript } = JSON.parse(JSON.stringify({ scenes: edit.scenes, mediaRef: edit.mediaRef, transcript: edit.transcript })) as Pick<typeof edit, "scenes" | "mediaRef" | "transcript">;
  ids.adopt({ sequenceScenes: scenes, mediaLibrary: { mediaRefs: [mediaRef] }, transcripts: [transcript] });
  (doc.sequenceScenes ??= []).push(...scenes);
  doc.mediaLibrary.mediaRefs.push(mediaRef);
  (doc.transcripts ??= []).push(transcript);
  // The combined ref goes in the "Sequences" folder of the media-file folder (made first in the
  // list when the project has none), the combined transcript in the root media folder.
  const fileFolder = doc.rootMediaFileFolder as { items?: Array<{ id?: string; items?: unknown[] }> } | undefined;
  if (fileFolder) {
    const items = (fileFolder.items ??= []);
    const seqFolder = items.find((it) => it.id === "sequences" && Array.isArray(it.items));
    const entry = { id: edit.mediaRef.id, type: "media_reference" };
    if (seqFolder) seqFolder.items!.push(entry);
    else items.unshift({ id: "sequences", name: "Sequences", items: [entry], type: "folder" } as { id: string; items: unknown[] });
  }
  const mediaFolder = doc.rootMediaFolder as { items?: unknown[] } | undefined;
  if (mediaFolder) (mediaFolder.items ??= []).push(edit.transcript.id);
  return resolve(doc);
}

// ─── deleteSequence ─────────────────────────────────────────────────────────

/** Remove a sequence — the objects `applyAddSequence` registers, and their folder entries — see
 *  the Edit's doc. Refuses (nothing changed) when the ref is not a sequence's combined ref,
 *  something else still plays it, or another sequence shares one of its track scenes. Immer-safe:
 *  arrays are reassigned, never spliced. */
function applyDeleteSequence(
  project: ResolvedProject,
  edit: Extract<Edit, { type: "deleteSequence" }>,
  ids: DocIds,
): ResolvedProject {
  const { doc } = project;
  const refId = edit.sequenceMediaRefId as string;
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === refId);
  const sceneIds = ref?.audio?.trackSceneIds ?? [];
  if (!ref || sceneIds.length === 0) throw new Error(`deleteSequence: ${refId} is not a sequence's combined media ref`);
  const own = new Set<string>(sceneIds);
  for (const r of doc.mediaLibrary.mediaRefs) {
    if (r.id === refId) continue;
    const shared = (r.audio?.trackSceneIds ?? []).filter((id) => own.has(id));
    if (shared.length > 0) throw new Error(`deleteSequence: sequence ${r.id} also lists track scene(s) ${shared.join(", ")}`);
  }
  const citers = sequenceCiters(doc, refId);
  if (citers.length > 0) {
    throw new Error(`deleteSequence: still used by ${citers.map((c) => `${c.kind} "${c.name || c.id}"`).join(", ")}`);
  }
  const transcriptIds = new Set((doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId === refId).map((t) => t.id));
  const gone = new Set<string>([refId, ...own, ...transcriptIds]);
  doc.mediaLibrary.mediaRefs = doc.mediaLibrary.mediaRefs.filter((r) => r.id !== refId);
  doc.sequenceScenes = (doc.sequenceScenes ?? []).filter((s) => !own.has(s.id));
  doc.transcripts = (doc.transcripts ?? []).filter((t) => !transcriptIds.has(t.id));
  // Folder entries: the combined ref sits in "Sequences" (rootMediaFileFolder), the transcript in
  // rootMediaFolder (a bare id string there). Every root folder is swept, nested folders included,
  // so no entry is left naming a removed object. Folders themselves stay, even when emptied.
  const prune = (folder: unknown): void => {
    const f = folder as { items?: unknown[] } | undefined;
    if (!f || !Array.isArray(f.items)) return;
    f.items = f.items.filter((it) => !gone.has(typeof it === "string" ? it : (it as { id?: string })?.id ?? ""));
    for (const it of f.items) if (it && typeof it === "object") prune(it);
  };
  for (const root of [doc.rootFolder, doc.rootCompositionFolder, doc.rootMediaFileFolder, doc.rootSceneFolder, doc.rootMediaFolder]) prune(root);
  ids.reread();
  invalidateAlignment(doc);
  return resolve(doc);
}

// ─── setTrackWords ──────────────────────────────────────────────────────────

/**
 * FULL-FIDELITY track replace (T4 of clean-into-descript.md). Replace a whole track
 * from timed `FormattedWord[]` — NOT count-locked. Sets the canonical alignment
 * wholesale, then re-renders each scene tau + the standalone Transcript from the words
 * whose `startTime` falls in that tau's audio span. Because words place by TIME (not
 * position), word count can change freely: merges (N→1), splits (1→N), and paragraph
 * breaks (the `\n` carried in `trailing`) all land correctly. Pair with a trailing
 * rebuildSequenceAlignment to roll up.
 */
function applySetTrackWords(
  project: ResolvedProject,
  edit: { type: "setTrackWords"; trackMediaRefId: string; newWords: TrackWord[] },
): ResolvedProject {
  const { doc } = project;
  // A source ref is SHARED — the same recording can back SequenceScenes in multiple sequences
  // (see docs/document-format.md → "The four layers" → Sharing). ALL of them read this one
  // alignment, so replacing it here must re-render EVERY consumer, not just the first — a
  // sequence a scope leaves out included (its scenes come from the document, not `tracks`).
  const consumers = project.tracks.filter((t) => t.mediaRef.id === edit.trackMediaRefId);
  if (consumers.length === 0) throw new Error(`setTrackWords: track ${edit.trackMediaRefId} not found`);
  const inScope = new Set(consumers.map((t) => t.scene.id));
  const outOfScope = project.scope
    ? (doc.sequenceScenes ?? []).filter((sc) => !inScope.has(sc.id) && sc.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId === edit.trackMediaRefId))
    : [];

  const words = [...edit.newWords].sort((a, b) => a.startTime - b.startTime);

  // 1) Replace the canonical alignment wholesale (every track.alignment aliases this array).
  const meta = consumers[0].mediaRef.voiceover?.metadata;
  if (!meta) throw new Error(`setTrackWords: track ${edit.trackMediaRefId} has no voiceover metadata`);
  // A word the edit leaves where it was keeps what the app stored on it besides its text and
  // times (`attrs`: the app's filler/correction flags, `tag`, `extra`). Rebuilt from the bare
  // word, times and speaker alone, every such word lost them on any track edit, even one that
  // only moves a break.
  const stored = new Map<string, AlignmentWord>();
  for (const a of meta.alignment ?? []) stored.set(`${a.word}|${a.startTime}|${a.endTime}`, a);
  meta.alignment = trackWordsToRaw(words).map(({ attrs: _a, tag: _t, extra: _e, ...w }) => {
    // the flags come from the stored word only: a word the edit moved is not that word any more
    const old = stored.get(`${w.word}|${w.startTime}|${w.endTime}`);
    return {
      ...w,
      ...(old?.attrs !== undefined ? { attrs: old.attrs } : {}),
      ...(old?.tag !== undefined ? { tag: old.tag } : {}),
      ...(old?.extra !== undefined ? { extra: old.extra } : {}),
    };
  });

  // 2) Re-render every SequenceScene reading this ref + 3) each standalone Transcript for it,
  //    by time-assignment. (Sibling sequences still need their combined rolled up — the caller
  //    fans a rebuildSequenceAlignment out to every affected sequence.)
  for (const t of consumers) renderTausFromWords(t.scene.timeline.superTau.taus, words);
  for (const sc of outOfScope) renderTausFromWords(sc.timeline.superTau.taus, words);
  for (const transcript of doc.transcripts ?? []) {
    if (transcript.transcriptVoiceoverRefId === edit.trackMediaRefId) {
      renderTausFromWords(transcript.timeline?.superTau?.taus ?? [], words);
    }
  }

  // 4) The clips that play the recording itself.
  refreshClips(doc, new Map([[edit.trackMediaRefId, () => words]]));

  invalidateAlignment(doc);
  return resolve(doc);
}

// ─── setTrackTrailings ──────────────────────────────────────────────────────

/** Change named words' trailing on one track scene: each clip holding one is paired with its
 *  own text, the trailings swapped, and rendered back. Nothing is written unless every word is
 *  found exactly once with the trailing the edit expects, in a clip whose text renders back as
 *  itself; otherwise it throws naming each word it refuses. */
function applySetTrackTrailings(project: ResolvedProject, edit: Extract<Edit, { type: "setTrackTrailings" }>): ResolvedProject {
  const track = project.tracks.find((t) => t.mediaRef.id === edit.trackMediaRefId && t.scene.id === edit.sceneId);
  if (!track) throw new Error(`setTrackTrailings: track scene ${edit.sceneId} on ${edit.trackMediaRefId} not found`);
  const key = (startTime: number, bare: string) => `${startTime}|${bare}`;
  const want = new Map(edit.words.map((w) => [key(w.startTime, w.bare), w]));
  const found = new Map<string, number>();
  const refused: string[] = [];
  const writes: { tau: Tau; text: string }[] = [];
  const taus = track.scene.timeline.superTau.taus;
  const wordsIn = wordSliceIndex(resolvedAlignmentForTrack(taus, track.alignment));
  for (const tau of taus) {
    if (!isActiveAudioTau(tau)) continue;
    const seg = tau.audioSegment;
    const raw = wordsIn(seg.offset, seg.offset + seg.duration);
    if (raw.length === 0) continue;
    let paired: FormattedWord[];
    try {
      paired = pairTextWithAlignment(tau.text?.string ?? "", raw);
    } catch {
      continue; // a clip that does not pair holds none of the named words as text
    }
    let hit = false;
    const out = paired.map((w) => {
      const k = key(w.startTime, w.bare);
      const c = want.get(k);
      if (!c) return w;
      found.set(k, (found.get(k) ?? 0) + 1);
      if (w.trailing !== c.from) {
        refused.push(`"${c.bare}" @${c.startTime}: its trailing is ${JSON.stringify(w.trailing)}, not ${JSON.stringify(c.from)}`);
        return w;
      }
      hit = true;
      return { ...w, trailing: c.to };
    });
    if (!hit) continue;
    if (renderFormattedWords(paired) !== tau.text?.string) {
      refused.push(`clip ${tau.id.slice(0, 8)}: its text does not render back from its words, so it cannot be changed word by word`);
      continue;
    }
    writes.push({ tau, text: renderFormattedWords(out) });
  }
  for (const w of edit.words) {
    const n = found.get(key(w.startTime, w.bare)) ?? 0;
    if (n === 0) refused.push(`"${w.bare}" @${w.startTime}: no longer on the track`);
    else if (n > 1) refused.push(`"${w.bare}" @${w.startTime}: in ${n} clips`);
  }
  if (refused.length) throw new Error(`setTrackTrailings: ${refused.length} word(s) refused on track scene "${track.scene.name ?? edit.sceneId}": ${refused.join("; ")}`);
  for (const { tau, text } of writes) tau.text = { ...tau.text, string: text };
  invalidateAlignment(project.doc);
  return resolve(project.doc);
}

/** Rewrite each audio tau's text from the words whose startTime lies in its source span. */
function renderTausFromWords(taus: Tau[], words: FormattedWord[]): void {
  for (const tau of taus) {
    // Only a clip of the recording carries alignment words (a struck one too: its text is kept
    // true). A silence spacer (usually offset 0) left in would scoop up every word in [0, duration].
    if (!holdsRecordedText(tau)) continue;
    const seg = tau.audioSegment;
    // Assign words by the SAME 50%-occupancy rule the read path uses
    // (formattedWordsForTrack → sliceFormattedWords), so write and read agree and no
    // boundary-straddling word is dropped on rollup. The old raw startTime-containment
    // filter disagreed with the read path and silently lost words on split/spacered tracks.
    const inTau = sliceFormattedWords(words, seg.offset, seg.duration);
    // A clip no word falls in has nothing to render: its text (a lone space, as the app writes
    // it) stays rather than becoming "".
    if (inTau.length === 0 && !(tau.text?.string ?? "").trim()) continue;
    tau.text = { ...tau.text, string: renderFormattedWords(inTau) };
  }
}

// ─── stretchCompReferences ──────────────────────────────────────────────────

/** Shared with spread-edits' per-clip counter: which clips a stretch at `at` touches. */
export const STRETCH_EPS = 1e-6;

/** Renumber every clip of a composition or a layer pinning one of the sequences by value, in place. The clip
 *  objects themselves survive (same id, text, attributes, effects) — only `offset` or
 *  `duration` changes — so no re-resolve is needed: every resolved pointer still reads
 *  the mutated segment. */
function applyStretchCompReferences(
  project: ResolvedProject,
  edit: { type: "stretchCompReferences"; sequenceMediaRefIds: string[]; at: number; delta: number },
): ResolvedProject {
  const seqIds = new Set(edit.sequenceMediaRefIds);
  for (const { tau } of clipsCiting(project.doc, (id) => seqIds.has(id))) {
    const a = tau.audioSegment;
    if (a.offset == null || a.duration == null) continue;
    if (a.offset >= edit.at - STRETCH_EPS) a.offset = plus(a.offset, edit.delta);
    else if (a.offset + a.duration > edit.at + STRETCH_EPS) a.duration += edit.delta;
  }
  invalidateAlignment(project.doc);
  return project;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

interface TauLocation {
  taus: Tau[];
  index: number;
  timeline: import("../types.js").Timeline;
  location:
    | { type: "composition" }
    | { type: "sequenceScene"; mediaRefId: string };
}

/**
 * Find the clip an edit names: one of a composition the project's scope takes in, or of a track.
 *
 * THROWS if the id matches more than one tau, in scenes of any kind. Ids are supposed to be unique, but
 * a historic minting bug could duplicate them (a real corruption: an edit
 * targeting a duplicated id landed on the wrong copy and shifted a lane by 232s).
 * Editing an ambiguous id silently corrupts the timeline, so refuse loudly — the
 * tau-id-unique lint names the duplicates; cli/fix-dup-tau-ids.ts repairs them.
 */
function findTau(project: ResolvedProject, tauId: string): TauLocation | null {
  let found: TauLocation | null = null;
  let matches = 0;
  const inScope = new Set(project.compositions.map((c) => c.composition.id));
  for (const { kind, scene, taus } of documentScenes(project.doc, ALL_SCENES)) {
    for (let index = 0; index < taus.length; index++) {
      if (taus[index].id !== tauId) continue;
      matches++;
      const { timeline } = scene;
      if (kind === "track") found ??= { taus, index, timeline, location: { type: "sequenceScene", mediaRefId: taus[index].audioSegment?.mediaRefId ?? "" } };
      else if (kind === "composition" && inScope.has(scene.id)) found ??= { taus, index, timeline, location: { type: "composition" } };
    }
  }

  if (matches > 1) {
    throw new Error(
      `tau id ${tauId} matches ${matches} taus — duplicate ids make edits land on the wrong copy. ` +
        `Run the tau-id-unique lint to locate them and cli/fix-dup-tau-ids.ts to repair.`,
    );
  }
  return found;
}

/**
 * Look up source words (sequence or track) for the tau's mediaRefId.
 *
 * For composition-located taus we deliberately do NOT use the composition's
 * pre-paired `formattedWords`. Composition taus can reference overlapping
 * source-time ranges (cut/paste/repeats), and the composition's pre-paired
 * array is per-tau-then-concatenated, so source-time slicing across the whole
 * array would pull in the same words twice. Sequence/track formattedWords
 * are unique per source time → safe to slice.
 *
 * Track-located taus return the per-track words (taus on a track don't
 * overlap in source time within the track).
 */
/** What a clip is carved from, by the kind of timeline it is on: a composition clip's text pairs
 *  with the words of the ref it cites (CompWord), a track clip's with its track's words
 *  (TrackWord). `refWords` are the cited ref's words either way. */
type CarveSource =
  | { layer: "comp"; refWords: RefWords }
  | { layer: "track"; refWords: TrackWord[] };

/** The clip's own words, paired from its source — composition or track words, as the layer says. */
const carveClipWords = (from: CarveSource, tau: Tau): CompWord[] | TrackWord[] | undefined =>
  from.layer === "comp" ? compClipWords(tau, from.refWords) : trackClipWords(tau, from.refWords);

function carveSourceForTau(
  project: ResolvedProject,
  tauLocation: TauLocation,
  tau: Tau,
): CarveSource {
  const seg = tau.audioSegment;
  if (tauLocation.location.type === "composition") {
    return { layer: "comp", refWords: seg?.mediaRefId ? mediaWords(project, seg.mediaRefId) : [] };
  }
  const track = seg?.mediaRefId ? project.tracks.find(t => t.mediaRef.id === seg.mediaRefId) : undefined;
  return { layer: "track", refWords: track?.formattedWords ?? [] };
}

/**
 * Carve the original tau text across multiple new specs.
 *
 * For composition taus we cannot slice `containerWords` directly by the
 * original tau's source-time range, because the words come from the source
 * mediaRef and don't carry composition-level formatting. We re-pair the
 * original tau's text against the source-time slice (`carveClipWords`)
 * to recover composition formatting, then carve those per-tau words for each
 * new spec.
 *
 * Returns one text string per spec. Specs covering no words get "\n".
 *
 * A spec may reach PAST the original tau (a trim that extends an edge, a take swap to other
 * source spans). Its text must then pair with the whole new span, or Descript rejects the
 * document ("corrupt text/audio alignment data") and refuses every edit. So each spec's words
 * are the container slice for its OWN span, with the original tau's formatted words substituted
 * where they overlap (by start time), keeping composition-level formatting (case, punctuation,
 * corrected words). Carving only the original tau's words gave an extended tau its old text
 * and a swapped one "\n" — 12 drifted taus on a real video project, 2026-09-25.
 */
function carveText(
  from: CarveSource,
  originalTau: Tau,
  specs: TauSpec[],
  rawAlignment: AlignmentWord[] = [],
): string[] {
  // A spacer piece (no mediaRefId) plays no media, so it has no words: it gets the no-words text
  // "\n" (the value the spacer test in apply-edits.test.ts pins). Carving it like a media piece
  // sliced the ref at the spacer's own [offset, offset+duration) — for the usual offset 0 the
  // recording's FIRST words — and wrote them onto the gap (found 2026-10-23 by the `descript beds`
  // smoke test).
  const carved = carveMediaText(from, originalTau, specs, rawAlignment);
  return specs.map((spec, i) => (spec.mediaRefId ? carved[i] : "\n"));
}

/** The ref's RAW alignment — the immutable word list under `containerWords`. Last-resort
 *  text source for a span the formatted words don't cover: `containerWords` only hold the
 *  track's ACTIVE ranges, so a piece that extends over cut audio has words here and nowhere
 *  else. (A drifted clip's own words are no longer missing — formattedWordsForTrack keeps
 *  them raw rather than skipping the clip.) */
function rawAlignmentFor(project: ResolvedProject, tau: Tau): AlignmentWord[] {
  const refId = tau.audioSegment?.mediaRefId;
  if (!refId) return [];
  const alignment = project.mediaRefById.get(refId)?.voiceover?.metadata?.alignment ?? [];
  // Share path: the alignment is an immer draft, and carving scans it once per piece
  // (wordsInSpan) — every element read a proxy trap that also mints a child draft.
  // `current` hands back the plain array with the same values: the untouched base itself
  // when the draft is unmodified (O(1), the usual case), else a one-off plain copy. The
  // carve only reads it. (240 silenced words on a ~28k-word episode spent ~9 s of a 15 s
  // share-path batch in those traps; the clone path, plain all along, took 4 s.)
  return plainOf(alignment);
}

/** Plain text for a media span straight from the raw alignment: the words Descript's own
 *  pairing (`lJ`) expects to find there, so the piece pairs even though no formatted word
 *  covered it. "\n" only when the span truly holds no words. A piece that ends mid-clip
 *  (`endsClip` false) ends with a space, not a paragraph break (see carveMediaText). */
function rawTextForSpan(rawAlignment: AlignmentWord[], offset: number, duration: number, endsClip = true): string {
  const words = wordsInSpan(rawAlignment, offset, offset + duration);
  return words.length > 0 ? words.map((w) => w.word).join(" ") + (endsClip ? "\n" : " ") : "\n";
}

/** The span's words as the raw alignment has them, each one's formatted twin from `sliced`
 *  where there is one. `containerWords` hold only a track's ACTIVE ranges, so a piece grown
 *  over audio that was silenced (a source-lane restore) has words there that the container
 *  lacks: slicing the container alone wrote text short of the alignment — new drift, and
 *  Descript refuses the clip (observed 2026-10-29: "I want" lost at a 353 s seam). The raw
 *  alignment is what the pairing check reads, so it decides WHICH words; formatting is kept
 *  wherever the container had the word. No raw alignment → `sliced` as it was. */
function fillFromRaw(sliced: FormattedWord[], rawAlignment: AlignmentWord[], offset: number, duration: number): FormattedWord[] {
  if (rawAlignment.length === 0) return sliced;
  const raw = wordsInSpan(rawAlignment, offset, offset + duration);
  if (raw.length === sliced.length && raw.every((w, i) => Math.abs(w.startTime - sliced[i].startTime) < 1e-6)) return sliced;
  const byStart = new Map(sliced.map((w) => [Math.round(w.startTime * 1e6), w]));
  return raw.map((w) => byStart.get(Math.round(w.startTime * 1e6))
    ?? rawStandIns([w])[0]);
}

function carveMediaText(
  from: CarveSource,
  originalTau: Tau,
  specs: TauSpec[],
  rawAlignment: AlignmentWord[],
): string[] {
  const seg = originalTau.audioSegment;
  if (!seg?.mediaRefId) return specs.map(() => "\n");
  // The ref's words, read only for times, bare words and formatting: either layer will do.
  const containerWords: FormattedWord[] = from.refWords;
  // No formatted words at all for this ref: carve from the raw alignment rather than
  // writing "\n" onto audio that has words (that text drifts — Descript's `lJ` pairs
  // each scene tau against the raw alignment, and a "\n" over 186 words fails it).
  // Only the piece that ends where the clip ended ends its paragraph (see the drift fallback).
  const endsClip = (off: number, dur: number): boolean => off + dur >= seg.offset + seg.duration - 1e-6;
  if (containerWords.length === 0) return specs.map((spec) => rawTextForSpan(rawAlignment, spec.offset ?? 0, spec.duration ?? 0, endsClip(spec.offset ?? 0, spec.duration ?? 0)));

  // The clip's own words (a composition clip's formatting recovered by re-pairing), by the
  // layer the caller named (carveClipWords). The pairing slices the ref's words to the tau's
  // range and re-pairs against the tau's text — so duplicate words from overlapping taus
  // elsewhere in the composition can't pollute the result.
  // A muted clip still holds its words, so it is paired as if audible: read as "no words", its
  // pieces took the ref's text and lost the clip's own punctuation and corrections.
  const tauWords = carveClipWords(from, { ...originalTau, isBlocked: false });
  if (!tauWords || tauWords.length === 0) {
    // Fallback: re-pairing failed (text/alignment drift on the original tau).
    // Slice containerWords directly by source-time as a last resort.
    // A piece whose span even that has nothing for falls through to the raw alignment: a
    // "\n" piece over spoken words is new drift, and every later split of it inherits the
    // blank (one episode lost 13k of one speaker's words that way, 2026-10-23, back when the resolver
    // skipped an unpairable clip outright). Raw alignment is the floor.
    const sliced = sliceFormattedWords(containerWords, seg.offset, seg.duration);
    return specs.map(spec => {
      const off = spec.offset ?? 0;
      const dur = spec.duration ?? 0;
      const s = fillFromRaw(sliced.length > 0 ? sliceFormattedWords(sliced, off, dur) : [], rawAlignment, off, dur);
      const last = endsClip(off, dur);
      if (s.length === 0) return rawTextForSpan(rawAlignment, off, dur, last);
      // The piece that ends where the clip ended ends its paragraph, as the clip's text did. A
      // piece that ends mid-clip keeps the slice's own spacing, as the paired path below does:
      // forcing "\n" there wrote a paragraph break mid-sentence, which a later re-join of the
      // pieces (rejoinRestoredEdits joins texts end to end) kept for good.
      return last ? renderFormattedWords(s).replace(/\s+$/, "") + "\n" : renderFormattedWords(s);
    });
  }

  // Each spec's words = the container slice for its own span, the original tau's formatted
  // word standing in wherever one exists at the same source time.
  // Read by time and text only, so the layer's clock does not matter from here on.
  const own: FormattedWord[] = tauWords;
  const formattedAt = new Map(own.map((w) => [w.startTime, w]));
  const lastOriginal = own[own.length - 1];
  return specs.map(spec => {
    const offset = spec.offset ?? 0;
    const duration = spec.duration ?? 0;
    const sliced = fillFromRaw(sliceFormattedWords(containerWords, offset, duration), rawAlignment, offset, duration).map((w) => formattedAt.get(w.startTime) ?? w);
    if (sliced.length === 0) return "\n";
    // The original's closing paragraph break belongs at the end of the tau, not mid-text when an
    // extension carries words past it. (Breaks inside the original are real paragraphs; kept.)
    const i = sliced.indexOf(lastOriginal);
    if (i >= 0 && i < sliced.length - 1 && lastOriginal.trailing.includes("\n")) sliced[i] = { ...lastOriginal, trailing: " " };
    return renderFormattedWords(sliced);
  });
}

/**
 * Validate that provided text matches pre-computed formattedWords in the time range.
 * Warns but doesn't throw on mismatch.
 */
function validateText(text: string, words: FormattedWord[], offset: number, duration: number): void {
  const sliced = sliceFormattedWords(words, offset, duration);
  const alignNorms = sliced.map((w) => normalizeWord(w.bare)).filter(Boolean);

  // Extract text words and normalize
  const tokenRe = /\S+/g;
  const textTokens: string[] = [];
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) textTokens.push(norm);
  }

  // Compare — warn but don't throw, since resolved alignment can differ
  // between sessions (e.g., after track edits change the active word set)
  if (textTokens.length !== alignNorms.length) {
    console.warn(
      `Text validation warning: text has ${textTokens.length} words but alignment has ${alignNorms.length} words in range [${offset}, ${offset + duration}]` +
      `\n  text: ${textTokens.slice(0, 8).join(" ")}${textTokens.length > 8 ? "…" : ""}` +
      `\n  align: ${alignNorms.slice(0, 8).join(" ")}${alignNorms.length > 8 ? "…" : ""}`,
    );
    return;
  }

  for (let i = 0; i < textTokens.length; i++) {
    if (textTokens[i] !== alignNorms[i]) {
      console.warn(
        `Text validation warning: word ${i} mismatch: text="${textTokens[i]}" vs alignment="${alignNorms[i]}"`,
      );
      return;
    }
  }
}

/**
 * Create a card boundary component anchored to a tau. `mint` gives the ids of the card and of its
 * transition effect: seeded where the client applies the edit too (R4 hash determinism), random in
 * a one-shot build.
 */
function makeCardBoundaryComponent(tauId: string, sortTiebreaker: number, mint: (tag: string) => string): CardBoundaryComponent {
  return {
    type: "cardBoundaryComponent",
    id: mint("card"),
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId, location: 0 },
    sortTiebreaker,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    layers: [],
    effects: [],
    videoFades: {
      fadeInDuration: -0.4,
      headCurve: "ease-in-and-out",
      headTransitionEffect: {
        type: "com.descript.smartTransition",
        id: mint("trans"),
        keyframes: [{ offset: 0, value: [1] }],
        isDisabled: false,
      },
    },
  };
}

/**
 * Heal Descript's "composition has tau but no card" invariant on every composition.
 *
 * Descript's client requires each composition's FIRST card boundary component to be anchored
 * to the composition's FIRST tau (location 0, time 0) — see the `oA` validator in the
 * decompiled source (reference/.../chunk-5007/14891.js:298-304). A composition with taus but
 * an empty (or mis-ordered) cards track loads + plays fine but throws `DocumentInvalidError:
 * Composition has tau but no card` the moment you edit text in the Descript UI. Our builders
 * normally add the start card (addComposition's `addCardBoundary`), but some compositions
 * (e.g. ones built without that flag) lack it; once we commit an edit to such a composition it
 * stays un-editable in Descript. This makes every committed composition satisfy the invariant.
 *
 * Scope: heals only the observed failure mode — a composition with taus but an EMPTY cards
 * track ("tau but no card"). A composition that already has card boundaries is left untouched
 * (reordering existing cards is out of scope and risks disturbing intentional structure); if
 * such a comp's first card isn't at the start, validateDocumentDeep flags it instead. Idempotent
 * — a pure no-op for any composition that already has a card.
 */
function ensureCompositionStartCards(doc: DescriptDocument): void {
  const ids = new DocIds(doc);
  for (const comp of doc.compositions ?? []) {
    const taus = comp.timeline?.superTau?.taus;
    if (!taus || taus.length === 0) continue;
    const cardsTrack = comp.timeline?.cards;
    if (!cardsTrack) continue; // cards track structurally absent — a deeper issue, leave to the validator
    const components = (cardsTrack.components ??= []);
    if (components.length > 0) continue; // already has card(s) — don't reorder/disturb them
    // Deterministic ids (seeded off the anchor tau) so a card-less comp heals to the SAME
    // card on every apply and on both client + server — otherwise the fresh randomUUID makes
    // the optimistic-apply hash-confirm mismatch on every edit (R4). Anchor tau is stable.
    const seed = comp.id + "|" + taus[0].id;
    const mint = (tag: string) => ids.mint(`${seed}|${tag}`);
    const card = makeCardBoundaryComponent(taus[0].id, 0.001, mint);
    // A VIDEO composition renders picture only through its cards' layers: a bare start card
    // is a scene with no video that has to be re-picked in the UI (a real video project,
    // 2026-09-26). Same deterministic-id contract for the layer and its effects.
    if (comp.isVideo) {
      const scene = defaultVideoScene(doc);
      if (scene) {
        card.layers = [
          videoCardLayer(comp.id, scene.id, {
            source: scene.videoMetadata,
            canvas: comp.videoMetadata,
            mintId: (tag) => mint("layer|" + tag),
          }),
        ];
      }
    }
    components.push(card);
  }
}

/**
 * After editing a track tau, recompute resolved alignment for the sequence
 * and refresh all compositions that reference the same sequence mediaRefId.
 *
 * SCOPE — what this does:
 *   - recomputes `freshSeqWords` from per-track formatted words (with cross-
 *     talk dedup via formattedWordsForSequence), in memory
 *   - refreshes each comp tau's text via `subtractTauTextByAlignment` (see
 *     refresh-composition.ts notes — subtractive only)
 *
 * SCOPE — what this does NOT do:
 *   - does NOT write back to `combinedRef.voiceover.metadata.alignment`. The
 *     persisted combined alignment field is left unchanged. This is fine for
 *     mute/silence/retake-removal flows because Descript's UI re-derives the
 *     visible combined-sequence words from per-track + dedup.
 *   - does NOT update the combined `Transcript`'s tau text.
 *   - assumes refreshes are subtractive — only safe when the new alignment
 *     is a subset of the old.
 *
 * For additive sequence rebuilds (recovering suppressed cross-talk words),
 * see `applyRebuildSequenceAlignment` instead — it writes all four parallel
 * structures directly. validity-and-drift.md has the full invariant.
 */
function cascadeTrackEdit(project: ResolvedProject, trackMediaRefId: string): void {
  for (const seq of project.sequences) {
    const hasTrack = seq.tracks.some((t) => t.mediaRef.id === trackMediaRefId);
    if (!hasTrack) continue;

    // 1. Recompute resolved alignment (which words are still active)
    const trackData = seq.tracks.map((t) => ({
      taus: t.scene.timeline.superTau.taus,
      alignment: t.alignment,
    }));
    const resolvedAlignment = resolvedAlignmentForSequence(trackData, seq.alignment);

    // 2. Recompute sequence formattedWords from the UPDATED track taus.
    // The track taus have already been spliced (spacers added) but
    // seq.formattedWords is stale — computed before the splice.
    // Without this, formattedWordsForTau slices at wrong times.
    const freshSeqWords = rollUpTracks(rollupTracksOf(seq));

    // 3. Refresh composition text — only taus referencing this sequence.
    // Build per-tau formattedWords from sequence words + composition tau text,
    // so each tau gets correctly scoped words with composition-level formatting.
    // When re-pairing fails (tau text is stale after track edits), the token
    // walker fallback needs deduped sequence words — not the raw resolved
    // alignment, which has extra words from overlap dedup that desync the cursor.
    const seqMediaRefId = seq.mediaRef.id;
    // Track-ref taus (a clip hand-spliced from the edited RAW track, not the
    // combined sequence) refresh from the edited track's own resolved alignment,
    // in the track's source time. Computed lazily — most comps have none.
    const editedTrack = seq.tracks.find((t) => t.mediaRef.id === trackMediaRefId);
    let freshTrackWords: TrackWord[] | undefined;
    let trackResolved: ReturnType<typeof resolvedAlignmentForTrack> | undefined;
    const trackRefData = () => {
      if (!freshTrackWords) {
        freshTrackWords = formattedWordsForTrack(editedTrack!.scene.timeline.superTau.taus, editedTrack!.alignment);
        trackResolved = resolvedAlignmentForTrack(editedTrack!.scene.timeline.superTau.taus, editedTrack!.alignment);
      }
      return { freshTrackWords, trackResolved: trackResolved! };
    };
    for (const rc of project.compositions) {
      const compTaus = rc.composition.timeline.superTau.taus;
      let changed = false;
      for (let i = 0; i < compTaus.length; i++) {
        const refId = compTaus[i].audioSegment?.mediaRefId;
        if (refId === seqMediaRefId) {
          const tauWords = compClipWords(compTaus[i], freshSeqWords) ?? [];
          // When re-pairing succeeded, use real resolved alignment (set intersection).
          // When it failed (tauWords empty), use deduped sequence words so the
          // token walker matches against the same word set as the composition text.
          const alignment = tauWords.length > 0
            ? resolvedAlignment
            : wordsToAlignment(freshSeqWords);
          compTaus[i] = subtractTauTextByAlignment(compTaus[i], alignment, tauWords);
          changed = true;
        } else if (editedTrack && refId === trackMediaRefId) {
          const { freshTrackWords: tw, trackResolved: tr } = trackRefData();
          const tauWords = compClipWords(compTaus[i], tw) ?? [];
          const alignment = tauWords.length > 0
            ? tr
            : wordsToAlignment(tw);
          compTaus[i] = subtractTauTextByAlignment(compTaus[i], alignment, tauWords);
          changed = true;
        }
      }
      if (changed) {
        rc.composition.timeline.superTau.taus = compTaus;
      }
    }
  }
}
