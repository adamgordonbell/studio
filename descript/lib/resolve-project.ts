/**
 * resolve-project.ts — a raw document read into tracks, sequences, compositions and their words.
 *
 *   in      a raw document, and which twin sequences to leave out
 *   out     pointers into `project.doc`, not copies: a write through them is a write to it. That is
 *           the document given, unless it needed a repair (lib/load-heals.ts): then a repaired copy,
 *           and the one given still says what it said
 *   owns    which transcript, recording and tracks belong together; when words are paired
 *   not     edits: `resolveProject` writes nothing. `resolveOwn` repairs in place, for a batch of edits
 */

// No node:* import: the FST client bundles this module. See migration-research/12 A0.
import type { SeqT, TrackT } from "./clock-types.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence, ResolvedTrack, ResolvedComposition, ResolvedVoiceMap, MediaRef, Composition, SequenceScope, LeftOut, Timeline, WordsByRef, TrackTau, AlignmentWord, Transcript } from "./types.js";
import { scopeDrops } from "./sequence-twins.js";
import { healDocument, healed } from "./load-heals.js";
import { inheritOpenedAs } from "./project-local-id.js";
import { plainOf } from "./plain.js";
import { recordingWords } from "./recording-words.js";
import { compLength } from "./coordinate-clock.js";
import { formattedWordsForTrack, formattedWordsForSequence, sequenceWordsFromStored } from "./resolve-formatted-words.js";
import { asRawWords, type RawWord, type RefWords, type TrackWord, type SeqWord } from "./text-layer.js";
import { formattedWordsForComposition } from "./comp-words.js";

/** Define `key` on `obj` as a value computed on first read (then cached). */
function lazyProp<T extends object, K extends keyof T>(obj: T, key: K, compute: () => T[K]): void {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      const v = compute();
      Object.defineProperty(obj, key, { value: v, enumerable: true, configurable: true, writable: true });
      return v;
    },
    set(v) {
      Object.defineProperty(obj, key, { value: v, enumerable: true, configurable: true, writable: true });
    },
  });
}

/** A sequence scene's media is a track's source ref; a ref with trackSceneIds is a sequence's. */
const trackRef = (r: MediaRef): ResolvedTrack["mediaRef"] => r as ResolvedTrack["mediaRef"];
const seqRef = (r: MediaRef): ResolvedSequence["mediaRef"] => r as ResolvedSequence["mediaRef"];

/** The media a timeline plays, by its first clip that plays any: a track that starts late, or a combined
 *  transcript, can begin with a silence. */
const playedRefId = (timeline: Timeline | undefined): string | undefined =>
  timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;

/** A track's own alignment paired with its text: TRACK time, by definition of a track. */
const trackWordsOf = (taus: TrackTau[], alignment: RawWord[]): TrackWord[] =>
  formattedWordsForTrack(taus, alignment);

export interface ResolveHow {
  /** Pair text with timing (formattedWords, for every track, sequence and composition) only when
   *  something reads it. That pairing is two thirds of a resolve on a long project, and a batch
   *  that makes many track edits before one rebuild (the spread batch) never reads it in between. */
  lazyWords?: boolean;
  /** resolve as if every twin of a chosen sequence were not there (lib/sequence-twins.ts) */
  scope?: SequenceScope;
}

/**
 * Resolve a raw Descript document into typed structures. `doc` is not changed. What comes back
 * points into `project.doc`: work on that one from here on, not on `doc`, which may still hold the
 * bad values a repair replaced.
 */
export function resolveProject(doc: DescriptDocument, opts?: ResolveHow): ResolvedProject {
  const whole = healed(doc);
  inheritOpenedAs(doc, whole);
  return resolved(whole, opts);
}

/**
 * The same for a document that is the caller's own to write (a batch of edits, over its clone or
 * its immer draft): repaired in place, so `project.doc` is always the very object given. The words
 * are read off a draft's plain values (lib/plain.ts), the edits made so far included.
 */
export function resolveOwn(doc: DescriptDocument, opts?: ResolveHow): ResolvedProject {
  healDocument(doc);
  return resolved(doc, opts);
}

function resolved(doc: DescriptDocument, opts: ResolveHow | undefined): ResolvedProject {
  const lazyWords = !!opts?.lazyWords;
  const scope = opts?.scope;
  const drops = scopeDrops(doc, scope);
  const mediaRefs = doc.mediaLibrary?.mediaRefs || [];
  const seqScenes = doc.sequenceScenes || [];
  const transcripts = doc.transcripts || [];

  // Build tracks: pair each sequenceScene with its transcript and mediaRef
  const tracks: ResolvedTrack[] = [];
  const leftOut: LeftOut[] = [];
  for (const scene of seqScenes) {
    if (drops.sceneIds.has(scene.id)) continue;
    const without = (reason: string, recording?: MediaRef, wordless = false) =>
      void leftOut.push({ kind: "track", id: scene.id, name: scene.name || scene.id.slice(0, 8), reason, wordless, ...(recording ? { recording } : {}) });
    const refId = playedRefId(scene.timeline);
    if (!refId) { without("no clip of it plays a recording", undefined, true); continue; }

    const mediaRef = mediaRefs.find((r) => r.id === refId);
    if (!mediaRef) { without(`its recording ${refId.slice(0, 8)} is not in the project`); continue; }

    const alignment = mediaRef.voiceover?.metadata?.alignment;
    if (!alignment || alignment.length === 0) { without(alignment ? "its recording has no words" : "its recording has no word list", mediaRef, !!alignment); continue; }

    const transcript = transcripts.find((t) => playedRefId(t.timeline) === refId);
    if (!transcript) { without("its recording has no transcript", mediaRef); continue; }

    const ownTranscript = transcript as Transcript<TrackT>; // its clips cite the recording
    const taus = scene.timeline.superTau.taus;
    // A source ref's alignment is the recording's own words (layer 1).
    const raw = asRawWords(alignment);
    const words = () => trackWordsOf(plainOf(taus), plainOf(raw));
    if (lazyWords) {
      const t = { scene, transcript: ownTranscript, mediaRef: trackRef(mediaRef), alignment: raw } as ResolvedTrack;
      lazyProp(t, "formattedWords", words);
      tracks.push(t);
    } else {
      tracks.push({ scene, transcript: ownTranscript, mediaRef: trackRef(mediaRef), alignment: raw, formattedWords: words() });
    }
  }

  // Find all sequences (combined refs): mediaRefs with audio.trackSceneIds
  const sequences: ResolvedSequence[] = [];
  for (const combinedRef of mediaRefs) {
    const sceneIds = combinedRef.audio?.trackSceneIds;
    if (!sceneIds?.length || drops.seqRefIds.has(combinedRef.id)) continue;
    // The combined ref's words and transcript are on the sequence's clock.
    const alignment = combinedRef.voiceover?.metadata?.alignment as AlignmentWord<SeqT>[] | undefined;
    const transcript = transcripts.find((t): t is Transcript<SeqT> => playedRefId(t.timeline) === combinedRef.id);
    // An empty word list is a sequence whose every word is silenced, which giving one back must find
    if (!transcript || !alignment) {
      leftOut.push({ kind: "sequence", id: combinedRef.id, name: combinedRef.displayName || combinedRef.id.slice(0, 8), reason: transcript ? "it has no words" : "it has no transcript", wordless: !!transcript });
      continue;
    }
    // Resolve constituent tracks from trackSceneIds
    const trackSceneIds = new Set(sceneIds);
    const seqTracks = tracks.filter((t) => trackSceneIds.has(t.scene.id));
    // Prefer Descript's stored sequence alignment as the source for sequence
    // formattedWords. The transcript's taus carry the rendered text Descript
    // produced when it built that alignment, so pairing them is exact.
    // Falls back to merge-based dedup of per-track formattedWords when the
    // transcript can't be paired (drift in legacy projects).
    const transcriptTaus = transcript.timeline?.superTau?.taus || [];
    const seqWords = (): { words: SeqWord[]; derived: boolean } => {
      let seqFormattedWords = sequenceWordsFromStored(plainOf(transcriptTaus), plainOf(alignment));
      // Pairing failed: the combined transcript text and the stored combined
      // alignment disagree. That is damage, not a normal state — measured across
      // 33 sequences of real project history it fired on exactly one, the
      // `122_roundtrip-lab` project whose editor-crash was root-caused in July.
      // The commit that added this path (6cab323) justified it as "drift in
      // legacy projects"; no healthy legacy project has ever hit it.
      //
      // We still roll up from the tracks rather than throwing, because
      // resolveProject is the loader for `lint` and `info` — the tools whose job
      // is to inspect exactly these projects. But the result is flagged, because
      // the previous behaviour silently handed a derived roll-up to callers that
      // believed they were reading stored state, which is the same failure that
      // let one episode's divergence hide behind a clean-looking `dump --sequence`.
      const wordsAreDerived = seqFormattedWords.length === 0 && alignment.length > 0;
      if (wordsAreDerived) {
        seqFormattedWords = formattedWordsForSequence(
          seqTracks.map(t => ({
            formattedWords: t.formattedWords,
            taus: plainOf(t.scene.timeline.superTau.taus),
            energies: plainOf(t.mediaRef.audio?.energies),
            alignment: plainOf(t.alignment),
          })),
        );
      }
      return { words: seqFormattedWords, derived: wordsAreDerived };
    };
    if (lazyWords) {
      const sq = { mediaRef: seqRef(combinedRef), transcript, alignment, tracks: seqTracks } as ResolvedSequence;
      let memo: { words: SeqWord[]; derived: boolean } | null = null;
      const get = () => (memo ??= seqWords());
      lazyProp(sq, "formattedWords", () => get().words);
      lazyProp(sq, "wordsAreDerived", () => get().derived);
      sequences.push(sq);
    } else {
      const w = seqWords();
      sequences.push({ mediaRef: seqRef(combinedRef), transcript, alignment, tracks: seqTracks, formattedWords: w.words, wordsAreDerived: w.derived });
    }
  }

  // Build voice map: voice.id and voice.speakerId both resolve to name
  const voices = doc.voices || [];
  const voiceById = new Map<string, string>();
  for (const v of voices) {
    voiceById.set(v.id, v.name);
    if (v.speakerId) voiceById.set(v.speakerId, v.name);
  }
  const voiceMap: ResolvedVoiceMap = { voices, byId: voiceById };

  // Build sequence words map for composition routing.
  // Combined refs → sequence formattedWords (sequence time).
  // Per-track refs → all the recording's words (source time), so composition taus referencing
  // per-track mediaRefs get words matching their source-time offsets, the ones the track no
  // longer plays too: the clip plays the recording, and the app holds its text to it.
  const wordsOf = new Map<string, () => RefWords>();
  for (const seq of sequences) {
    wordsOf.set(seq.mediaRef.id, () => seq.formattedWords);
    for (const t of seq.tracks) wordsOf.set(t.mediaRef.id, () => recordingWords(t));
  }
  const wordsRead = new Map<string, RefWords>();
  const sequenceWordsById: WordsByRef = {
    get: (id) => {
      const read = wordsRead.get(id) ?? wordsOf.get(id)?.();
      if (read) wordsRead.set(id, read);
      return read;
    },
    has: (id) => wordsOf.has(id),
    keys: () => wordsOf.keys(),
    size: wordsOf.size,
  };

  // Build enriched compositions
  const mediaRefById = new Map(mediaRefs.map(r => [r.id, r]));
  // A composition that plays a left-out twin is left out with it.
  const inScope = (comp: Composition) =>
    drops.seqRefIds.size === 0 || !(comp.timeline?.superTau?.taus ?? []).some((t) => drops.seqRefIds.has(t.audioSegment?.mediaRefId ?? ""));
  const compositions: ResolvedComposition[] = (doc.compositions || []).filter(inScope).map(comp => {
    const taus = comp.timeline?.superTau?.taus || [];
    const duration = compLength(taus);
    const sourceRefs = new Map<string, MediaRef>();
    for (const tau of taus) {
      const mrid = tau.audioSegment?.mediaRefId;
      if (mrid && !sourceRefs.has(mrid)) {
        const ref = mediaRefById.get(mrid);
        if (ref) sourceRefs.set(mrid, ref);
      }
    }
    if (lazyWords) {
      const rc = { composition: comp, taus, duration, sourceRefs } as ResolvedComposition;
      lazyProp(rc, "formattedWords", () => formattedWordsForComposition(plainOf(taus), sequenceWordsById));
      return rc;
    }
    const compFormattedWords = formattedWordsForComposition(plainOf(taus), sequenceWordsById);
    return { composition: comp, taus, duration, sourceRefs, formattedWords: compFormattedWords };
  });

  // Standalone media: not part of any sequence, not a global asset
  const sequenceRefIds = new Set<string>();
  for (const seq of sequences) {
    sequenceRefIds.add(seq.mediaRef.id);
    for (const t of seq.tracks) sequenceRefIds.add(t.mediaRef.id);
  }
  const standaloneMedia = mediaRefs.filter(
    r => !sequenceRefIds.has(r.id) && !drops.seqRefIds.has(r.id) && (r.audio || r.video) && !r.isGlobalAsset
  );

  return {
    leftOut,
    sequences,
    tracks,
    compositions,
    voiceMap,
    mediaRefById,
    sequenceWordsById,
    standaloneMedia,
    doc,
    ...(scope ? { scope } : {}),
  };
}
