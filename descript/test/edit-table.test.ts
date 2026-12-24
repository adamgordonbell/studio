/**
 * edit-table.test.ts — every edit type against every small document of test/edit-table-fixtures.ts.
 *
 * TABLE has a row for each type in the `Edit` union: a type without one does not compile. A row is
 * a few batches, and each batch runs on every fixture it can apply to. Whatever a batch does, its
 * result must have (`findings`):
 *   - no id that repeats and did not before, whatever kind of object it is on
 *   - no reason for the app to reject the document that was not there before
 *   - no line from the save gate that was not there before
 *   - the same bytes when the edit is applied again; an edit that mints random ids is compared
 *     with those ids numbered in order
 *   - an input document and an edit object left as they were
 * and, a test of its own, the share path gives the clone path's bytes.
 *
 * A cell in KNOWN or SHARE_KNOWN is a bug found and not fixed: `it.fails`, so its fix turns the cell
 * red until the line is gone. Below the table are the bugs that need a document or a question of
 * their own, held the same way.
 */
import { asRef, asSeq, asTrack } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { CUT, FIXTURES, GUEST, HOST, LENGTH, MUSIC, SEQ, clipsOf, compOf, idsIn, marker, pin, pinScene, recite, silenceInPlace, stringsIn, timeline, volume, type FixtureName } from "./edit-table-fixtures.js";
import { untold } from "./heard-diff.js";
import { newSequenceEdit } from "../lib/add-sequence.js";
import { appProblems } from "../lib/app-validate.js";
import { ORDERED_TRACKS } from "../lib/component-order.js";
import { pieceOf } from "../lib/clip-piece.js";
import { makeTau, resolveProject, storeWords } from "../lib/doc-helpers.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { didOf } from "../lib/fst/did.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { serializeDoc } from "../lib/hash-doc.js";
import { trackById, asSeqRefId } from "../lib/id-types.js";
import { lintForSave } from "../lib/save-gate.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";
import { deterministicId } from "../lib/doc-ids.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { partsBetween, swapped } from "../lib/store/swap-parts.js";
import { storedWordKey } from "../lib/store/stored-word.js";
import type { Edit, RecordingSpec, SpacerSpec, TauSpec } from "../lib/store/types.js";
import type { CardBoundaryComponent, DescriptDocument, MediaRef, ResolvedProject, Tau, Transcript } from "../lib/types.js";
import { isAudioTau } from "../lib/types.js";

type Doc = DescriptDocument;
type EditType = Edit["type"];

/** The fixture, changed by `change`, resolved as a command on its first sequence resolves it. */
function load(fixture: FixtureName, change?: (doc: Doc) => void): ResolvedProject {
  const doc = FIXTURES[fixture]();
  change?.(doc);
  return resolveProject(doc, fixture === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined);
}

/** `f`, worked out once per document: the cells of a fixture share the document they start from. */
function once<T>(f: (doc: Doc) => T): (doc: Doc) => T {
  const had = new WeakMap<Doc, T>();
  return (doc) => {
    if (!had.has(doc)) had.set(doc, f(doc));
    return had.get(doc)!;
  };
}
const starts = new Map<string, ResolvedProject>();
/** `load`, once for each fixture and way of changing it: `findings` checks that no edit changes it. */
function start(fixture: FixtureName, batch: { first?: (doc: Doc) => void }): ResolvedProject {
  const key = `${fixture} ${batch.first ?? ""}`;
  if (!starts.has(key)) starts.set(key, load(fixture, batch.first));
  return starts.get(key)!;
}

// ─── What every result is held to ───────────────────────────────────────────

const added = <T>(before: Iterable<T>, after: Iterable<T>): T[] => {
  const had = new Set(before);
  return [...after].filter((x) => !had.has(x));
};
const problemKeys = once((doc) => new Set(appProblems(doc).map((p) => p.key)));
const gateLines = once((doc) => lintForSave(doc, doc));
const startIds = once(idsIn);
const newProblems = (before: Doc, after: Doc): string[] => {
  const had = problemKeys(before);
  return appProblems(after).filter((p) => !had.has(p.key)).map((p) => `app: ${p.message}`);
};
function newRepeats(before: Doc, after: Doc): string[] {
  const had = startIds(before);
  return [...idsIn(after)].filter(([id, at]) => at.length > Math.max(1, had.get(id)?.length ?? 0)).map(([id, at]) => `repeated id: ${id} at ${at.join(", ")}`);
}
/** The document's bytes, each id the edit minted replaced by its place among them. */
function numbered(before: Doc, after: Doc): string {
  const had = startIds(before);
  let out = serializeDoc(after);
  [...idsIn(after).keys()].filter((id) => !had.has(id)).forEach((id, i) => (out = out.replaceAll(id, `minted-${i}`)));
  return out;
}

/** What is wrong with the result of `edits` that was not wrong with `p`. */
function newlyWrong(p: ResolvedProject, edits: Edit[], after: Doc = applyEdits(p, edits).doc): string[] {
  return [...newRepeats(p.doc, after), ...newProblems(p.doc, after), ...added(gateLines(p.doc), lintForSave(after, p.doc)).map((l) => `save gate: ${l}`)];
}

const bytesOf = (p: ResolvedProject, ids: Row["ids"], doc: Doc): string => (ids === "fixed" ? serializeDoc(doc) : numbered(p.doc, doc));

function findings(p: ResolvedProject, edits: Edit[], ids: Row["ids"]): string[] {
  const [doc, given] = [serializeDoc(p.doc), JSON.stringify(edits)];
  const [first, second] = [applyEdits(p, edits).doc, applyEdits(p, edits).doc];
  return [
    ...newlyWrong(p, edits, first),
    ...(bytesOf(p, ids, second) === bytesOf(p, ids, first) ? [] : ["a second apply gives another document"]),
    ...(serializeDoc(p.doc) === doc ? [] : ["the input document changed"]),
    ...(JSON.stringify(edits) === given ? [] : ["the edit object changed"]),
  ];
}
/** Not told by the receipt, or told and not so (test/heard-diff.ts). */
function untoldBy(p: ResolvedProject, edits: Edit[]): string[] {
  const after = applyEdits(p, edits);
  const put = edits.find((e) => e.type === "stretchCompReferences");
  return untold(p, after, didOf({ pre: p, edits, after }), put && { ruler: put.sequenceMediaRefIds[0], at: put.at, by: put.delta });
}
function shareFindings(p: ResolvedProject, edits: Edit[], ids: Row["ids"]): string[] {
  const doc = serializeDoc(p.doc);
  const [clone, share] = [undefined, { share: true }].map((opts) => bytesOf(p, ids, applyEdits(p, edits, opts).doc));
  return [...(share === clone ? [] : ["the share path gives another document"]), ...(serializeDoc(p.doc) === doc ? [] : ["the input document changed"])];
}

/** A test that `wrong` finds nothing; with `bug`, one that must find something. A throw is not the
 *  bug: it fails either way. */
function holds(name: string, bug: string | undefined, wrong: () => string[]): void {
  if (!bug) return it(name, () => expect(wrong()).toEqual([]));
  it.fails(`${name} (${bug})`, () => {
    let found: string[];
    try {
      found = wrong();
    } catch (e) {
      console.error(e);
      return;
    }
    expect(found).toEqual([]);
  });
}

// ─── Batches ────────────────────────────────────────────────────────────────

const specOf = (t: Tau, offset: number = t.audioSegment!.offset, duration: number = t.audioSegment!.duration): RecordingSpec => {
  if (!isAudioTau(t)) throw new Error(`${t.id} plays no recording`);
  return pieceOf(t.audioSegment, asRef(offset), duration, t);
};
const clip = (p: ResolvedProject, n: number): Tau => clipsOf(p.doc)[n - 1];
const seqOf = (p: ResolvedProject) => p.sequences[0];
const rebuild = (p: ResolvedProject, more: { full?: boolean } = {}): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seqOf(p).mediaRef.id, ...more });
const trackOf = (p: ResolvedProject, ref: string) => seqOf(p).tracks.find((t) => t.mediaRef.id === ref)!;
const gap = (duration: number): SpacerSpec => ({ offset: asRef(0), duration });

/** `from`–`to` of a track played as silence. */
function silence(p: ResolvedProject, ref: string, from: number, to: number): Edit {
  const [t] = trackOf(p, ref).scene.timeline.superTau.taus;
  return { type: "replaceTau", tauId: t.id, newTaus: [specOf(t, 0, from), gap(to - from), specOf(t, to, LENGTH - to)] };
}
/** Two seconds put into both tracks at 5 s, and all that plays the sequence moved along. */
function spread(p: ResolvedProject): Edit[] {
  const sequenceMediaRefId = seqOf(p).mediaRef.id;
  return [
    ...seqOf(p).tracks.map((track): Edit => {
      const [t] = track.scene.timeline.superTau.taus;
      return { type: "replaceTau", tauId: t.id, newTaus: [specOf(t, 0, 5), gap(2), specOf(t, 5, LENGTH - 5)] };
    }),
    { type: "adjustSequenceDuration", sequenceMediaRefId, at: asSeq(5), deltaSeconds: 2 },
    { type: "stretchCompReferences", sequenceMediaRefIds: [sequenceMediaRefId], at: asSeq(5), delta: 2 },
    rebuild(p, { full: true }),
  ];
}
/** One word of a recording corrected. */
const correct = (p: ResolvedProject, ref: string, from: string, to: string): Edit =>
  setTrackWordsEdit(trackOf(p, ref), trackOf(p, ref).formattedWords.map((w) => (w.bare === from ? { ...w, bare: to, formatted: w.formatted.replace(from, to) } : w)));
/** Every composition that plays the first sequence, deleted. */
const deleteComps = (p: ResolvedProject): Edit[] => p.compositions.map((c) => ({ type: "deleteComposition", compositionId: c.composition.id }));
/** The words of the first sequence rendered as another merge might have left them. */
function storeOtherWord(doc: Doc): void {
  for (const w of doc.mediaLibrary.mediaRefs.find((r) => r.id === SEQ)!.voiceover!.metadata!.alignment!) if (w.word === "hotel") w.word = "motel";
  for (const scene of [...doc.compositions, ...doc.transcripts, ...doc.pinScenes!]) {
    for (const t of scene.timeline.superTau.taus) if (t.audioSegment?.mediaRefId === SEQ) t.text.string = t.text.string.replace("hotel", "motel");
  }
}
const newSequence = (p: ResolvedProject): Extract<Edit, { type: "addSequence" }> => {
  let n = 0;
  const text = (ref: string) => p.tracks.find((t) => t.mediaRef.id === ref)!.transcript.timeline.superTau.taus[0].text.string;
  return newSequenceEdit(p, { name: "fresh", mintId: () => `fresh-${n++}`, tracks: [HOST, GUEST].map((mediaRefId) => ({ mediaRefId, name: mediaRefId, text: text(mediaRefId) })) });
};
const newRef = (): MediaRef => ({ id: "rec-new", displayName: "new.wav", audio: { duration: 2 }, voiceover: { metadata: { alignment: [{ word: "uniform", startTime: 0.2, endTime: 0.8, speaker: { speakerId: "v-host" } }] } } });
const newTranscript = (clipId = "script-new-clip"): Transcript => ({
  id: "script-new", name: "new", type: "transcript", transcriptVoiceoverRefId: "rec-new",
  timeline: timeline("script-new", [{ ...makeTau({ text: "Uniform.\n", mediaRefId: "rec-new", offset: asRef(0), duration: 2 }), id: clipId }]),
});
const allBut = (...not: FixtureName[]): FixtureName[] => (Object.keys(FIXTURES) as FixtureName[]).filter((f) => !not.includes(f));

interface Batch {
  edits: (p: ResolvedProject) => Edit[];
  /** a change to the document first, for an edit that repairs something */
  first?: (doc: Doc) => void;
  /** the fixtures it can apply to; all, when left out */
  on?: FixtureName[];
}
interface Row {
  /** does the edit mint its ids at random? */
  ids: "fixed" | "random";
  batches: Record<string, Batch>;
}

const TABLE: { [T in EditType]: Row } = {
  replaceTau: { ids: "fixed", batches: {
    "removes the first clip": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 1).id, newTaus: [] }] },
    "removes a clip with a card, a marker and layers on it": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 3).id, newTaus: [] }] },
    "removes every clip": { edits: (p) => clipsOf(p.doc).map((t) => ({ type: "replaceTau", tauId: t.id, newTaus: [] })) },
    "splits a clip in the middle of a word": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 1).id, newTaus: [specOf(clip(p, 1), 0, 1.5), specOf(clip(p, 1), 1.5, 3.5)] }] },
    "speeds a clip up": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 3).id, newTaus: [{ ...specOf(clip(p, 3)), speed: 2 }] }] },
    "trims a clip": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 1).id, trim: true, newTaus: [specOf(clip(p, 1), 1, 3)] }] },
    "extends a clip": { edits: (p) => [{ type: "replaceTau", tauId: clip(p, 3).id, trim: true, newTaus: [specOf(clip(p, 3), 10, 5)] }] },
    "splits each clip in two": { edits: (p) => clipsOf(p.doc).map((t) => ({ type: "replaceTau", tauId: t.id, newTaus: [specOf(t, t.audioSegment!.offset, 2), specOf(t, t.audioSegment!.offset + 2, t.audioSegment!.duration - 2)] })) },
    "splits a clip, then its first piece": { edits: (p) => [2, 1].map((at) => ({ type: "replaceTau", tauId: clip(p, 1).id, newTaus: [specOf(clip(p, 1), 0, at), specOf(clip(p, 1), at, at === 2 ? 3 : 1)] })) },
    "silences a track word, rebuilt": { edits: (p) => [silence(p, HOST, 2, 3), rebuild(p)] },
  } },
  restoreTaus: { ids: "fixed", batches: {
    "puts a clip back before another, and one at the end": { edits: (p) => {
      const back = (n: number) => { const t = clip(p, n), { text, ...rest } = structuredClone(t); return { ...specOf(t), text: text.string, clip: rest }; };
      return [
        { type: "replaceTau", tauId: clip(p, 2).id, newTaus: [] }, { type: "replaceTau", tauId: clip(p, 4).id, newTaus: [] },
        { type: "restoreTaus", compositionId: CUT, beforeTauId: clip(p, 3).id, newTaus: [back(2)] }, { type: "restoreTaus", compositionId: CUT, beforeTauId: null, newTaus: [back(4)] },
      ];
    } },
  } },
  insertTaus: { ids: "fixed", batches: {
    "puts a struck clip with a fade after the first": { edits: (p) => [{ type: "insertTaus", afterTauId: clip(p, 1).id, newTaus: [{ ...specOf(clip(p, 1), 13, 2), isBlocked: true, channels: "audio", audioFades: { fadeInDuration: 0.1 } }] }] },
    "puts two clips in front of the first": { edits: (p) => [{ type: "insertTaus", beforeTauId: clip(p, 1).id, newTaus: [specOf(clip(p, 1), 1, 2), specOf(clip(p, 1), 13, 2)] }] },
    "puts two clips after the first": { edits: (p) => [{ type: "insertTaus", afterTauId: clip(p, 1).id, newTaus: [specOf(clip(p, 1), 1, 2), specOf(clip(p, 1), 13, 2)] }] },
  } },
  moveTaus: { ids: "fixed", batches: {
    "the last clip to the front": { edits: (p) => [{ type: "moveTaus", tauIds: [clip(p, 4).id], beforeTauId: clip(p, 1).id }] },
    "the first two to the end": { edits: (p) => [{ type: "moveTaus", tauIds: [clip(p, 1).id, clip(p, 2).id], beforeTauId: null }] },
  } },
  addComposition: { ids: "random", batches: {
    "with markers and cards": { edits: (p) => [{ type: "addComposition", name: "new", registerInFolder: true, addCardBoundary: true, specs: clipsOf(p.doc).map((t) => specOf(t)), markers: [{ text: "One", tauIndex: 0 }, { text: "Two", tauIndex: 0 }, { text: "Three", tauIndex: 2 }], cardBoundaries: [{ tauIndex: 1 }, { tauIndex: 2 }] }] },
    "with no card asked for": { edits: (p) => [{ type: "addComposition", name: "new", registerInFolder: true, specs: [specOf(clip(p, 2))] }] },
    "a video one": { on: ["cards"], edits: (p) => [{ type: "addComposition", name: "new", registerInFolder: true, addCardBoundary: true, cardBoundaries: [{ tauIndex: 1 }], videoMetadata: compOf(p.doc).videoMetadata, specs: clipsOf(p.doc).map((t) => specOf(t)) }] },
  } },
  copyComposition: { ids: "random", batches: {
    "a copy": { edits: () => [{ type: "copyComposition", sourceCompositionName: CUT, newName: "copy" }] },
    "a copy of the copy": { edits: () => [{ type: "copyComposition", sourceCompositionName: CUT, newName: "copy" }, { type: "copyComposition", sourceCompositionName: "copy", newName: "copy 2" }] },
  } },
  deleteComposition: { ids: "fixed", batches: {
    "by id": { edits: () => [{ type: "deleteComposition", compositionId: CUT }] },
    "by name": { edits: () => [{ type: "deleteComposition", compositionName: CUT }] },
  } },
  setMarkers: { ids: "random", batches: {
    "two on one clip, one on another": { edits: (p) => [{ type: "setMarkers", compositionId: CUT, markers: [{ tauId: clip(p, 1).id, text: "One" }, { tauId: clip(p, 1).id, text: "Two" }, { tauId: clip(p, 4).id, text: "Three" }] }] },
    "none": { edits: () => [{ type: "setMarkers", compositionId: CUT, markers: [] }] },
    "one kept, put inside a clip, and a new one": { edits: (p) => [{ type: "setMarkers", compositionId: CUT, markers: [{ tauId: clip(p, 1).id, text: "New" }, { id: "cut-middle", tauId: clip(p, 4).id, location: 5, text: "Middle" }] }] },
  } },
  setMarkerTexts: { ids: "fixed", batches: {
    "renames one": { edits: () => [{ type: "setMarkerTexts", compositionId: CUT, texts: [{ id: "cut-intro", text: "Opening" }] }] },
  } },
  setMarkerAnchors: { ids: "fixed", batches: {
    "swaps two sections": { edits: (p) => [{ type: "setMarkerAnchors", compositionId: CUT, anchors: [{ markerId: "cut-intro", tauId: clip(p, 4).id, location: 5 }, { markerId: "cut-middle", tauId: clip(p, 2).id, location: 0 }] }] },
  } },
  sortCompositionComponents: { ids: "fixed", batches: {
    "in order already": { edits: () => ORDERED_TRACKS.map((track) => ({ type: "sortCompositionComponents", compositionId: CUT, track })) },
    "markers out of order": { first: (d) => compOf(d).timeline.noAudioTrack!.components.reverse(), edits: () => [{ type: "sortCompositionComponents", compositionId: CUT, track: "noAudioTrack" }] },
  } },
  setVideoCardSource: { ids: "random", batches: {
    "a card with no layer": { on: ["cards"], first: (d) => Object.assign(compOf(d).timeline.cards!.components[1], { layers: [], layoutInfo: undefined }) && delete (compOf(d) as { storyboardCues?: unknown }).storyboardCues, edits: (p) => [{ type: "setVideoCardSource", compositionId: CUT, cardId: "cut-card-2", sequenceSceneId: p.doc.sequenceScenes![0].id }] },
    "a layer that shows a scene with no picture": { on: ["cards"], first: (d) => { (compOf(d).timeline.cards!.components[1] as CardBoundaryComponent).layers![0].sequenceSceneId = d.sequenceScenes![1].id; }, edits: (p) => [{ type: "setVideoCardSource", compositionId: CUT, cardId: "cut-card-2", sequenceSceneId: p.doc.sequenceScenes![0].id }] },
  } },
  remintDuplicateEffectIds: { ids: "random", batches: {
    "one id on three effects": { first: (d) => { for (const t of clipsOf(d).slice(0, 3)) t.audioSegment!.effects = [volume("fx")]; }, edits: () => [{ type: "remintDuplicateEffectIds", effectId: "fx" }] },
  } },
  remintDuplicateCardLayerIds: { ids: "random", batches: {
    "one id on two layers": { on: ["cards"], first: (d) => { (compOf(d).timeline.cards!.components[2] as CardBoundaryComponent).layers![0].id = "cut-card-1-layer"; (compOf(d).timeline.cards!.components[2] as { layoutInfo?: unknown }).layoutInfo = {}; }, edits: () => [{ type: "remintDuplicateCardLayerIds", layerId: "cut-card-1-layer" }] },
  } },
  setSceneEffects: { ids: "fixed", batches: {
    "a volume effect on a track": { edits: (p) => [{ type: "setSceneEffects", sceneId: seqOf(p).tracks[0].scene.id, effects: [volume("track-fx")] }] },
  } },
  addAudioPin: { ids: "fixed", batches: {
    "from the sequence and from a recording": { edits: (p) => [SEQ, GUEST].map((mediaRefId) => ({ type: "addAudioPin", compositionId: CUT, anchorTauId: clip(p, 3).id, mediaRefId, offset: asRef(17), duration: 1, fade: 0.05 })) },
  } },
  addMusicLayer: { ids: "fixed", batches: {
    "two on one clip, one nudged": { edits: (p) => [0, -0.3].map((offsetFromBaseTime) => ({ type: "addMusicLayer", compositionId: CUT, anchorTauId: clip(p, 3).id, location: 5, offsetFromBaseTime, mediaRefId: MUSIC, offset: asRef(0), duration: 10, fadeOut: 2, keyframes: [{ offset: 0, value: 1 }, { offset: 4, value: 0.2 }] })) },
  } },
  addMediaRef: { ids: "fixed", batches: {
    "a sound with no words": { edits: () => [{ type: "addMediaRef", mediaRef: { id: "rec-new", displayName: "new.wav", audio: { duration: 2 } } }] },
    "a recording and its transcript": { edits: () => [{ type: "addMediaRef", mediaRef: newRef(), transcript: newTranscript() }] },
  } },
  addSequence: { ids: "fixed", batches: {
    "not rebuilt": { edits: (p) => [newSequence(p)] },
    // under a scope the new sequence is one more twin left out: `add-sequence` works on the whole project
    "rebuilt": { on: allBut("twins"), edits: (p) => { const e = newSequence(p); return [e, { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId(e.mediaRef.id), full: true }]; } },
  } },
  deleteSequence: { ids: "fixed", batches: {
    // a layer that plays the sequence refuses the delete
    "after its compositions": { on: allBut("pinned", "struck"), edits: (p) => [...deleteComps(p), { type: "deleteSequence", sequenceMediaRefId: seqOf(p).mediaRef.id }] },
  } },
  adjustSequenceDuration: { ids: "fixed", batches: {
    "two seconds longer": { edits: (p) => [{ type: "adjustSequenceDuration", sequenceMediaRefId: seqOf(p).mediaRef.id, at: asSeq(LENGTH), deltaSeconds: 2 }] },
  } },
  stretchCompReferences: { ids: "fixed", batches: {
    "a spread": { edits: spread },
  } },
  rebuildSequenceAlignment: { ids: "fixed", batches: {
    "nothing changed": { edits: (p) => [rebuild(p)] },
    "in full": { edits: (p) => [rebuild(p, { full: true })] },
  } },
  swapParts: { ids: "fixed", batches: {
    "a clip removed": { edits: (p) => [{ type: "swapParts", parts: partsBetween(p.doc, applyEdits(p, [{ type: "replaceTau", tauId: clip(p, 2).id, newTaus: [] }]).doc) }] },
    "a clip removed and put back": { edits: (p) => { const parts = partsBetween(p.doc, applyEdits(p, [{ type: "replaceTau", tauId: clip(p, 1).id, newTaus: [] }]).doc); return [{ type: "swapParts", parts }, { type: "swapParts", parts: swapped(parts) }]; } },
  } },
  setSequenceWords: { ids: "fixed", batches: {
    "a stored word set to the track's": { first: storeOtherWord, edits: (p) => computeResetWordEdits(p, { sequenceName: SEQ }).edits },
  } },
  setSequenceBreaks: { ids: "fixed", batches: {
    "a paragraph joined to the next": { edits: (p) => { const [at, next] = seqOf(p).formattedWords.slice(4, 6).map(storedWordKey); return [{ type: "setSequenceBreaks", sequenceMediaRefId: seqOf(p).mediaRef.id, breaks: [{ at, next, from: "\n", to: " " }] }]; } },
  } },
  setTrackWords: { ids: "fixed", batches: {
    "a host word, rebuilt": { edits: (p) => [correct(p, HOST, "lima", "lemur"), rebuild(p)] },
    "a guest word, rebuilt": { edits: (p) => [correct(p, GUEST, "quebec", "québec"), rebuild(p)] },
    "a guest word, not rebuilt": { edits: (p) => [correct(p, GUEST, "golf", "gulf")] },
  } },
  setTrackTrailings: { ids: "fixed", batches: {
    "a paragraph break after a word": { edits: (p) => { const t = trackOf(p, HOST); return [{ type: "setTrackTrailings", trackMediaRefId: t.mediaRef.id, sceneId: t.scene.id, words: [{ startTime: asTrack(1.2), bare: "bravo", from: " ", to: "\n" }] }]; } },
  } },
  setTranscriptTauText: { ids: "fixed", batches: {
    "other punctuation": { edits: (p) => { const [t] = trackOf(p, HOST).transcript.timeline.superTau.taus; return [{ type: "setTranscriptTauText", tauId: t.id, text: t.text.string.replace(",", ";") }]; } },
  } },
};

interface Known {
  on: FixtureName[];
  bug: string;
}
/** What the table finds wrong today, by `type: batch`. */
const KNOWN: Record<string, Known> = {};
/** Where the share path and the clone path part today. */
const SHARE_KNOWN: Record<string, Known> = {};

const cells = Object.entries(TABLE).flatMap(([type, row]) =>
  Object.entries(row.batches).flatMap(([name, batch]) => (batch.on ?? allBut()).map((fixture) => ({ type, batch, fixture, ids: row.ids, key: `${type}: ${name}` }))));

describe("the fixtures", () => {
  it.each(allBut())("%s: a document the app accepts, no id used twice, nothing for the save gate", (name) => {
    const doc = FIXTURES[name]();
    expect(appProblems(doc)).toEqual([]);
    expect([...idsIn(doc)].filter(([, at]) => at.length > 1)).toEqual([]);
    expect(lintForSave(doc)).toEqual([]);
    const before = serializeDoc(doc);
    resolveProject(doc);
    expect(serializeDoc(doc), "resolving it changes nothing").toBe(before);
  });

  it.each(allBut())("%s: the id walk finds the ids the app's own table does", (name) => {
    const doc = FIXTURES[name]();
    // A highlighter may share its id with nothing: one for every string in the document makes the
    // validator name each string that is the id of an object it knows.
    const strings = [...stringsIn(doc)].filter((s) => s !== "yellow" && s !== "temp:vo-meta-track");
    const probe = { ...doc, highlighters: [...doc.highlighters!, ...strings.map((id) => ({ ...doc.highlighters![0], id }))] };
    const known = appProblems(probe).filter((p) => p.kind === "shared id").map((p) => p.id);
    // and two kinds the table leaves out: the app checks no id of a cue track or of this folder
    const unchecked = (id: string) => id.endsWith("-cueTrack") || id === "root-media";
    expect([...idsIn(doc).keys()].filter((id) => id !== "yellow" && !unchecked(id)).sort()).toEqual(known.sort());
  });
});

describe.each([
  ["every edit on every fixture", KNOWN, findings],
  ["every edit on the share path", SHARE_KNOWN, shareFindings],
  ["what is told of every edit", {} as Record<string, Known>, untoldBy],
] as const)("%s", (_, known, check) => {
  for (const { type, batch, fixture, ids, key } of cells) {
    holds(`${key}: ${fixture}`, known[key]?.on.includes(fixture) ? known[key].bug : undefined, () => {
      const p = check === findings ? start(fixture, batch) : load(fixture, batch.first);
      const edits = batch.edits(p);
      if (!edits.some((e) => e.type === type)) throw new Error(`the batch has no ${type}`);
      return check(p, edits, ids);
    });
  }

  it("its known bugs are cells of the table", () => {
    const named = Object.entries(known).flatMap(([key, { on }]) => on.map((f) => `${key}: ${f}`));
    expect(added(cells.map((c) => `${c.key}: ${c.fixture}`), named)).toEqual([]);
  });
});

// ─── Bugs that need a document or a question of their own ───────────────────

/** Ids that the composition `from` and the layers' scenes had in `before`, which `copy` still names. */
const namesOf = (doc: Doc, copy: string, before: Doc, from: string): string[] => {
  const strings = stringsIn(compOf(doc, copy));
  return [...idsIn([compOf(before, from), before.pinScenes]).keys()].filter((id) => strings.has(id)).map((id) => `the copy names ${id}`);
};
/** Layers' scenes that no composition plays. */
const orphanLayers = (doc: Doc): string[] => {
  const strings = stringsIn(doc.compositions);
  return doc.pinScenes!.filter((s) => !strings.has(s.id)).map((s) => `nothing plays layer ${s.id}`);
};
const copyAs = (name: string): Edit => ({ type: "copyComposition", sourceCompositionName: CUT, newName: name });
const compId = (doc: Doc, name: string): string => doc.compositions.find((c) => c.name === name)!.id;
const cutHostWord = (doc: Doc) => silenceInPlace(doc, `${SEQ}-host`, 2, 3);
const checked = (p: ResolvedProject): ResolvedProject => {
  if (appProblems(p.doc).length > 0) throw new Error(`the app rejects the document to begin with: ${appProblems(p.doc)[0].message}`);
  return p;
};

describe("layers", () => {
  holds("a layer of a recording has every word the recording has there", undefined, () =>
    newlyWrong(checked(load("plain", cutHostWord)), [{ type: "addAudioPin", compositionId: CUT, anchorTauId: "cut-3", mediaRefId: HOST, offset: asRef(1), duration: 3 }]));

  holds("deleting a composition takes its layers' scenes with it", undefined, () =>
    orphanLayers(applyEdits(load("pinned"), [{ type: "deleteComposition", compositionId: CUT }]).doc));

  holds("a layer laid on a clip that the same batch removes is not half lost", undefined, () =>
    orphanLayers(applyEdits(load("plain"), [
      { type: "addAudioPin", compositionId: CUT, anchorTauId: "cut-2", mediaRefId: SEQ, offset: asRef(16), duration: 1 },
      { type: "replaceTau", tauId: "cut-2", newTaus: [] },
    ]).doc));
});

describe("component order", () => {
  /** One clip whose words all fall in its first half, with a layer nudged from its second word and
   *  one on its last: by the words' own times the last word's comes first, by share of the text second. */
  const uneven = (doc: Doc) => {
    const comp = compOf(doc);
    comp.timeline.superTau.taus.length = 1;
    recite(clipsOf(doc)[0], HOST, 0, 10);
    comp.timeline.noAudioTrack!.components.length = comp.timeline.cards!.components.length = 1;
    doc.pinScenes = ["a", "b"].map((id) => pinScene(id, { ...makeTau({ text: "", mediaRefId: MUSIC, offset: asRef(0), duration: 1 }), id: `${id}-clip` }));
    comp.timeline.pins!.components = [pin("pin-b", "cut-1", "b", 1, 26), pin("pin-a", "cut-1", "a", 2, 6, 3.5)];
  };
  holds("layers the app has in order stay in order", undefined, () =>
    newProblems(FIXTURES.plain(), applyEdits(checked(load("trackRef", uneven)), []).doc));

  holds("components of the legacy voiceover track stay in order through a move", undefined, () =>
    newlyWrong(checked(load("plain", (d) => { compOf(d).timeline.LEGACY_voiceoverMetadataTrack!.components = [marker("old-1", "cut-2", "", 1), marker("old-2", "cut-3", "", 2)]; })),
      [{ type: "moveTaus", tauIds: ["cut-4"], beforeTauId: "cut-1" }]));
});

describe("text against the recording", () => {
  holds("a new clip of a recording has every word the recording has there", undefined, () =>
    newlyWrong(checked(load("trackRef", cutHostWord)), [{ type: "addComposition", name: "new", addCardBoundary: true, specs: [{ mediaRefId: HOST, offset: asRef(0), duration: 5 }] }]));

  holds("silences on both tracks, and their undo, leave a clip of a recording its words", undefined, () => {
    const p = checked(load("trackRef"));
    const texts = (q: ResolvedProject) => clipsOf(q.doc).map((t) => t.text.string);
    const specs = p.tracks.flatMap((t) => t.formattedWords.filter((_, i) => i % 3 === 1).map((w) => ({ track: trackById(t.mediaRef.id), s0: w.startTime, s1: w.endTime })));
    const { edits } = buildTrackRedactBatchEdits(p, specs);
    const after = applyEdits(p, edits, { share: true });
    const rows = manualEntriesForEdits(p, edits, { op: "silence-fillers" });
    const undone = undoRows(after, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
    if (specs.length < 4 || rows.length === 0 || undone.refused.length > 0) throw new Error("nothing silenced, or not undone");
    return [after, undone.project].flatMap((q) => [...newProblems(p.doc, q.doc), ...texts(q).filter((t, i) => t !== texts(p)[i])]);
  });

  /** the sequence's own transcript in two clips, cut at `at` */
  const inTwoClips = (at: number) => (doc: Doc) => {
    const taus = doc.transcripts.find((t) => t.transcriptVoiceoverRefId === SEQ)!.timeline.superTau.taus;
    taus.push({ ...structuredClone(taus[0]), id: "script-seq-rest" });
    recite(taus[0], SEQ, 0, at);
    recite(taus[1], SEQ, at, LENGTH - at);
  };
  it.each([["before the cut", 8, [[0, 10], [10, 12]]], ["at the cut", 5, [[0, 7], [7, 15]]], ["after the cut", 3, [[0, 3], [3, 19]]]] as const)(
    "a spread %s of a sequence transcript in two clips keeps both on their words", (_, cut, spans) => {
      const p = checked(load("plain", inTwoClips(cut)));
      const after = applyEdits(p, spread(p));
      expect(newlyWrong(p, spread(p), after.doc)).toEqual([]);
      const { taus } = seqOf(after).transcript.timeline.superTau;
      expect(taus.map((t) => [t.audioSegment!.offset, t.audioSegment!.duration])).toEqual(spans);
      expect(taus.map((t) => t.text.string).join("").trimEnd()).toBe(FIXTURES.plain().transcripts.find((t) => t.transcriptVoiceoverRefId === SEQ)!.timeline.superTau.taus[0].text.string);
    });

  it("a clip of a track takes its spelling from that track, not from another sequence's over the same recording", () => {
    const p = checked(load("twins", (d) => silenceInPlace(d, `${SEQ}-host`, 1, 2))); // "bravo,"
    const whole = resolveProject(p.doc); // both sequences, as a command on the project sees them
    const twin = whole.sequences[1].tracks[0].scene.timeline.superTau.taus;
    const { doc } = applyEdits(whole, [
      { type: "replaceTau", tauId: twin[0].id, newTaus: [specOf(twin[0], 0, 4), specOf(twin[0], 4, LENGTH - 4)] },
      ...whole.sequences.map((s): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id })),
    ]);
    const texts = doc.sequenceScenes!.find((s) => s.id === whole.sequences[1].tracks[0].scene.id)!.timeline.superTau.taus.map((t) => t.text.string);
    expect(texts.join("")).toBe(twin[0].text.string);
  });

  // a silence, and a clip of a recording, each given a clip of the sequence to play in its place
  it.each([["a silence", gap(2)], ["a clip of a recording", { mediaRefId: GUEST, offset: 6, duration: 2 }]] as [string, TauSpec][])("%s replaced by a clip that plays something else has the words of that", (_, was) => {
    const p = applyEdits(load("trackRef"), [{ type: "replaceTau", tauId: "cut-2", newTaus: [was] }]);
    expect(appProblems(p.doc)).toEqual([]);
    const { doc } = applyEdits(p, [{ type: "replaceTau", tauId: "cut-2", newTaus: [{ mediaRefId: SEQ, offset: asRef(10), duration: 3 }] }]);
    expect(appProblems(doc)).toEqual([]);
    expect(clipsOf(doc)[1].text.string).toBe("Kilo lima mike, ");
  });

  holds("opening a project with a word longer than 2 s leaves clips and words agreeing", undefined, () => {
    const doc = FIXTURES.plain();
    // "kilo" lasts from 10 to 14, and the third clip starts at 11.5 with most of it
    for (const r of doc.mediaLibrary.mediaRefs) {
      const meta = r.voiceover?.metadata;
      if (r.id !== HOST && r.id !== SEQ) continue;
      storeWords(meta!, { alignment: meta!.alignment!.filter((w) => !["lima", "mike", "november"].includes(w.word)) });
      Object.assign(meta!.alignment!.find((w) => w.word === "kilo")!, { startTime: 10, endTime: 14 });
    }
    for (const s of [...doc.sequenceScenes!, ...doc.transcripts]) for (const t of s.timeline.superTau.taus) t.text.string = t.text.string.replace(" lima mike, november", "");
    recite(clipsOf(doc)[2], SEQ, 11.5, 3.5);
    clipsOf(doc)[2].text.string = "Kilo oscar.\n";
    if (appProblems(doc).length > 0) throw new Error(appProblems(doc)[0].message);
    return newProblems(doc, resolveProject(structuredClone(doc)).doc);
  });
});

describe("copying and deleting a composition", () => {
  for (const fixture of ["pinned", "cards"] as const) {
    holds(`a copy names nothing inside the original: ${fixture}`, undefined, () => {
      const p = load(fixture);
      const { doc } = applyEdits(p, [copyAs("copy")]);
      return namesOf(doc, compId(doc, "copy"), p.doc, CUT);
    });
    holds(`a copy outlives the original: ${fixture}`, undefined, () => newlyWrong(load(fixture), [copyAs("copy"), { type: "deleteComposition", compositionId: CUT }]));
  }

  holds("deleting a composition takes it out of the old root folder too", undefined, () =>
    newlyWrong(checked(load("plain", (d) => { d.rootFolder!.items.push({ id: CUT, type: "composition" }); })), [{ type: "deleteComposition", compositionId: CUT }]));

  holds("deleting a composition leaves no card layer of another one naming it", undefined, () => {
    const doc = structuredClone(applyEdits(load("cards"), [copyAs("copy")]).doc);
    const copy = compOf(doc, compId(doc, "copy")) as { storyboardCues?: unknown } & ReturnType<typeof compOf>;
    delete copy.storyboardCues;
    for (const c of copy.timeline.cards!.components as (CardBoundaryComponent & { layoutInfo?: unknown })[]) {
      delete c.layoutInfo;
      c.layers![0].sourceSceneId = CUT;
    }
    return newlyWrong(checked(resolveProject(doc)), [{ type: "deleteComposition", compositionId: CUT }]);
  });

  it("a sequence whose picture a card still shows is not deleted", () => {
    const p = checked(load("cards", (d) => clipsOf(d).forEach((t, i) => recite(t, i % 2 ? GUEST : HOST, t.audioSegment!.offset, t.audioSegment!.duration))));
    expect(() => applyEdits(p, [{ type: "deleteSequence", sequenceMediaRefId: asSeqRefId(SEQ) }])).toThrow(/still used by composition/);
  });
});

describe("ids", () => {
  holds("a new sequence whose clip has the id of another", undefined, () => {
    const p = load("plain");
    const e = newSequence(p);
    e.scenes[0].timeline.superTau.taus[0].id = "cut-1";
    return newlyWrong(p, [e]);
  });
  holds("a new recording whose transcript clip has the id of another", undefined, () => newlyWrong(load("plain"), [{ type: "addMediaRef", mediaRef: newRef(), transcript: newTranscript("cut-1") }]));

  holds("an inserted clip given an effect of another clip", undefined, () =>
    newlyWrong(load("cards"), [{ type: "insertTaus", afterTauId: "cut-2", newTaus: [{ ...specOf(clip(load("cards"), 2), 6, 2), effects: [volume("cut-1-volume")] }] }]));

  holds("a split under a sequence scope sees the ids of the twin's composition", undefined, () => {
    const doc = JSON.parse(serializeDoc(FIXTURES.twins()).replaceAll('"twin-cut-1"', JSON.stringify(deterministicId("cut-1|piece1")))) as Doc;
    const p = checked(resolveProject(doc, { scope: { sequenceRefIds: [SEQ] } }));
    return newlyWrong(p, [{ type: "replaceTau", tauId: "cut-1", newTaus: [specOf(clip(p, 1), 0, 2), specOf(clip(p, 1), 2, 3)] }]);
  });
});

describe("what an edit loses without a word", () => {
  holds("what the spec of an inserted clip says besides its span", undefined, () => {
    const p = load("plain");
    const more: Partial<TauSpec> = { isBlocked: true, ignoreAlignment: true, channels: "audio", audioFades: { fadeInDuration: 0.1 } };
    const { isBlocked, ignoreAlignment, audioSegment } = clipsOf(applyEdits(p, [{ type: "insertTaus", afterTauId: "cut-1", newTaus: [{ ...specOf(clip(p, 1), 13, 2), ...more }] }]).doc)[1];
    const got: Record<string, unknown> = { isBlocked, ignoreAlignment, ...audioSegment };
    return Object.entries(more).filter(([k, v]) => JSON.stringify(got[k]) !== JSON.stringify(v)).map(([k]) => `no ${k}`);
  });
  // the clip that moves and its marker; then a clip that keeps its neighbour before it, and its marker
  for (const [what, tauId] of [["a clip that is moved", "cut-4"], ["a clip whose next clip is moved", "cut-3"]]) {
    holds(`the place of a marker on ${what}`, undefined, () => {
      const p = load("plain", (d) => { compOf(d).timeline.noAudioTrack!.components = [marker("here", tauId, "Here", 1)]; });
      const { doc } = applyEdits(checked(p), [{ type: "moveTaus", tauIds: ["cut-4"], beforeTauId: "cut-1" }]);
      const { tauAnchor } = compOf(doc).timeline.noAudioTrack!.components[0] as ReturnType<typeof marker>;
      return tauAnchor.tauId === tauId && tauAnchor.location === 0 ? [] : [`on ${tauAnchor.tauId} at ${tauAnchor.location}`];
    });
  }
  it("the start card stays at the start when its clip is moved, the others go with theirs", () => {
    const { doc } = applyEdits(load("cards"), [{ type: "moveTaus", tauIds: ["cut-1"], beforeTauId: null }]);
    const at = (d: Doc) => compOf(d).timeline.cards!.components.map((c) => (c as CardBoundaryComponent).id + " on " + (c as CardBoundaryComponent).tauAnchor.tauId);
    expect(at(doc)).toEqual(at(load("cards").doc).map((s) => s.replace("cut-1", "cut-2")));
  });
  it("the first card is on the clip put in front of the first, and the others stay", () => {
    const p = load("cards"), at = (d: Doc) => compOf(d).timeline.cards!.components.map((c) => (c as CardBoundaryComponent).tauAnchor.tauId);
    const { doc } = applyEdits(p, [{ type: "insertTaus", beforeTauId: "cut-1", newTaus: [specOf(clip(p, 1), 1, 2)] }]);
    expect(at(doc)).toEqual([clipsOf(doc)[0].id, ...at(p.doc).slice(1)]);
  });
  it.each([
    ["removes", [], "cut-3", 0],
    ["cuts in two after its place", [[5, 4], [9, 1]], "cut-2", 8],
    ["cuts in two before its place", [[5, 1], [6, 4]], undefined, 0],
  ] as const)("a marker moved to a clip that the same batch %s", (_, pieces, tauId, location) => {
    const p = load("plain");
    const { doc } = applyEdits(p, [
      { type: "setMarkerAnchors", compositionId: CUT, anchors: [{ markerId: "cut-intro", tauId: "cut-2", location: 8 }] }, // on "golf"
      { type: "replaceTau", tauId: "cut-2", newTaus: pieces.map(([from, length]) => specOf(clip(p, 2), from, length)) },
    ]);
    const { tauAnchor } = compOf(doc).timeline.noAudioTrack!.components.find((c) => c.id === "cut-intro") as ReturnType<typeof marker>;
    expect(tauAnchor).toEqual({ tauId: tauId ?? clipsOf(doc)[2].id, location });
  });
  holds("a marker put on a clip that the same batch removes", undefined, () => {
    const { doc } = applyEdits(load("plain"), [{ type: "setMarkers", compositionId: CUT, markers: [{ tauId: "cut-2", text: "Here" }] }, { type: "replaceTau", tauId: "cut-2", newTaus: [] }]);
    return compOf(doc).timeline.noAudioTrack!.components.length === 1 ? [] : ["no marker"];
  });
  holds("the highlight on a clip that is trimmed", undefined, () => {
    const p = load("cards");
    const { doc } = applyEdits(p, [{ type: "replaceTau", tauId: "cut-1", trim: true, newTaus: [specOf(clip(p, 1), 0, 3)] }]);
    return clipsOf(doc)[0].text.attributes.length === 1 ? [] : ["no highlight"];
  });
});
