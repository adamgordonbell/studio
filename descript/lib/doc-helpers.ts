/**
 * doc-helpers.ts — Correct-by-construction helpers for Descript document objects.
 *
 * makeTau() and makeTrack() eliminate the class of bugs where inline object
 * literals forget required fields (text.attributes, effects, etc.).
 * assertMediaRefsExist() catches dangling mediaRefId references at build time.
 */

// No node:* import: the FST client bundles this module. See migration-research/12 A0.
import type { Tau, TrackComponent, DescriptDocument, ResolvedProject, ResolvedSequence, ResolvedTrack, ResolvedComposition, ResolvedVoiceMap, MediaRef, FormattedWord, Composition, SequenceScope, WordsByRef } from "./types.js";
import { scopeDrops } from "./sequence-twins.js";
import { uuid } from "./doc-ids.js";
import { plainOf } from "./plain.js";
import { recordingWords } from "./recording-words.js";
import { renderFormattedWords } from "./text/formatted-word.js";
import { asRef } from "./clock-types.js";
import { renderedDuration } from "./coordinate-clock.js";
import { formattedWordsForTrack, formattedWordsForSequence, sequenceWordsFromStored } from "./resolve-formatted-words.js";
import { asRawWords, type RawWord, type RefWords, type TrackWord, type SeqWord } from "./text-layer.js";
import { formattedWordsForComposition } from "./comp-words.js";
import { ANCHOR_TRACK_NAMES } from "./component-order.js";

// ─── makeTau ─────────────────────────────────────────────────────────────────

interface MakeTauOpts {
  text: string;
  mediaRefId?: string;
  offset?: number;
  duration: number;
  gain?: number;
  speed?: number;
  suppressAutoMerge?: boolean;
  isScriptClip?: boolean;
  effects?: import("./types.js").Effect[];
}

/**
 * Build a valid Tau. Always includes text.attributes:[], always has an id.
 * Produces audioSegment when mediaRefId or duration > 0.
 */
export function makeTau(opts: MakeTauOpts): Tau {
  const tau: Tau = {
    id: uuid(),
    text: { string: opts.text, attributes: [] },
    ignoreAlignment: false,
    isBlocked: false,
    isScriptClip: opts.isScriptClip ?? false,
  };

  tau.audioSegment = {
    offset: asRef(opts.offset ?? 0), // a clip's offset is on its own clip clock
    duration: opts.duration,
    gain: opts.gain ?? 1,
    speed: opts.speed ?? 1,
    suppressAutoMerge: opts.suppressAutoMerge ?? false,
    effects: opts.effects ?? [],
    ...(opts.mediaRefId ? { mediaRefId: opts.mediaRefId } : {}),
  };

  return tau;
}

// ─── formattedWordsToTau ─────────────────────────────────────────────────────

/** Build a Tau from a group of FormattedWords. Derives text, offset, and
 *  duration from the words. Bridges the text layer (FormattedWord) and
 *  the document model (Tau). */
export function formattedWordsToTau(
  words: FormattedWord[],
  mediaRefId: string,
  opts?: { blocked?: boolean; suppressAutoMerge?: boolean },
): Tau {
  const text = renderFormattedWords(words);
  const tau = makeTau({
    text,
    mediaRefId,
    offset: words[0].startTime,
    duration: words[words.length - 1].endTime - words[0].startTime,
    suppressAutoMerge: opts?.suppressAutoMerge ?? false,
  });
  if (opts?.blocked) tau.isBlocked = true;
  return tau;
}

// ─── makeTrack ───────────────────────────────────────────────────────────────

/**
 * Build a valid TrackComponent. Always has id and components array.
 */
export function makeTrack(type: string, components?: TrackComponent["components"]): TrackComponent {
  return {
    type,
    id: uuid(),
    components: components ?? [],
  };
}

// ─── assertMediaRefsExist ────────────────────────────────────────────────────

/**
 * Throw if any tau references a mediaRefId not in the given set.
 * Call after building/mutating taus, before adding to document.
 */
export function assertMediaRefsExist(taus: Tau[], mediaRefIds: Set<string>): void {
  for (const tau of taus) {
    const mrid = tau.audioSegment?.mediaRefId;
    if (mrid && !mediaRefIds.has(mrid)) {
      throw new Error(
        `Tau ${tau.id.substring(0, 8)} references mediaRefId ${mrid.substring(0, 8)} ` +
        `which does not exist in mediaLibrary (${mediaRefIds.size} known refs)`
      );
    }
  }
}

// ─── invalidateAlignment ─────────────────────────────────────────────────────

/**
 * Clear isAlignmentValid, so the document does not claim what an edit may have changed. The app
 * checks the text whatever the flag says (docs/document-format.md, "What the app checks").
 * Call after any mutation that changes tau text or offsets.
 */
export function invalidateAlignment(doc: DescriptDocument): void {
  if (doc.validity) {
    doc.validity.isAlignmentValid = false;
  }
}

// ─── resolveProject ─────────────────────────────────────────────────────────

/** Maximum allowed duration for a single alignment word. Real STT words are
 *  well under 1s; anything larger is corrupt data (typically the recognizer
 *  failed to terminate the word boundary across a pause/cross-talk and the
 *  word's endTime jumped to the next word's start). */
export const MAX_WORD_DURATION = 2.0;

/** Where an alignment word really ends at the latest, whatever its stored end says. */
export const clampedEnd = (w: { startTime: number; endTime: number }): number => Math.min(w.endTime, w.startTime + MAX_WORD_DURATION);

/** Clamp degenerate alignment word endTimes in place. Two clamps:
 *  1. Cap any word's duration at MAX_WORD_DURATION (catches corrupt STT data
 *     where a word's endTime jumped far past its real boundary — e.g. across
 *     a long cross-talk pause where the recognizer never terminated cleanly).
 *  2. Ensure endTime never exceeds the next word's startTime.
 *  Idempotent.
 *
 *  SAFE under the alignment-text invariant (validity-and-drift.md): only
 *  endTime values change; word count and content stay identical, so all
 *  paired text in transcripts/comp taus continues to lJ-pair correctly.
 *  Verified on this project's per-track transcripts via per-track-lj-check
 *  scratch script. */
function clampAlignmentEndTimes(alignment: { startTime: number; endTime: number }[]): void {
  for (let i = 0; i < alignment.length; i++) {
    const w = alignment[i];
    if (w.endTime - w.startTime > MAX_WORD_DURATION) {
      w.endTime = w.startTime + MAX_WORD_DURATION;
    }
    if (i + 1 < alignment.length && w.endTime > alignment[i + 1].startTime) {
      w.endTime = alignment[i + 1].startTime;
    }
  }
}

/** Would `clampAlignmentEndTimes` write anything? Read-only: true when some word trips either
 *  test. When none does, the clamp is a no-op (each write is guarded by its own test, and the
 *  first never fires, so the second sees the original values). */
function alignmentNeedsClamp(alignment: readonly { startTime: number; endTime: number }[]): boolean {
  for (let i = 0; i < alignment.length; i++) {
    const w = alignment[i];
    if (w.endTime - w.startTime > MAX_WORD_DURATION) return true;
    if (i + 1 < alignment.length && w.endTime > alignment[i + 1].startTime) return true;
  }
  return false;
}

/** Convert any non-integer `tauAnchor.location` values to integer character
 *  offsets. Descript asserts integer locations (chunk-5007/76768 →
 *  ../143948 `j` comparator → `getTimeOffsetForTextOffset`). Pre-fix,
 *  `reanchorPositions` wrote time fractions in 0..1 — this clamp recovers
 *  those by treating the fractional value as a fraction of textLen.
 *  Returns the number of components fixed. */
function clampComponentLocations(doc: DescriptDocument): number {
  let fixed = 0;
  const comps = doc.compositions || [];
  for (const comp of comps) {
    const tl = comp.timeline;
    if (!tl) continue;
    const taus = tl.superTau?.taus || [];
    const tauTextLen = new Map<string, number>();
    for (const t of taus) tauTextLen.set(t.id, t.text?.string?.length ?? 0);

    for (const trackName of ANCHOR_TRACK_NAMES) {
      const track = (tl as unknown as Record<string, unknown>)[trackName];
      if (!track || typeof track !== "object" || Array.isArray(track)) continue;
      const components = (track as { components?: unknown[] }).components;
      if (!Array.isArray(components)) continue;
      for (const c of components) {
        const anchor = (c as { tauAnchor?: { tauId: string; location: number } }).tauAnchor;
        if (!anchor || typeof anchor.location !== "number") continue;
        if (Number.isInteger(anchor.location)) continue;
        const textLen = tauTextLen.get(anchor.tauId) ?? 0;
        // Treat the legacy fractional value as a fraction of textLen.
        anchor.location = Math.max(0, Math.min(textLen, Math.round(anchor.location * textLen)));
        fixed++;
      }
    }
  }
  return fixed;
}

/**
 * A sequence's user-facing name. Refs made in the app carry `name`; refs made by
 * create-project / add-media carry `displayName` (and the combined transcript's name).
 * Select sequences by this, never by `mediaRef.name` alone.
 */
export function sequenceLabel(s: ResolvedSequence): string {
  return s.mediaRef.name || (s.mediaRef as { displayName?: string }).displayName || s.transcript?.name || "";
}

/** The sequence with tracks a command names: by label, an exact match first, then the first
 *  whose label contains `name` (case ignored); without a name, the first sequence with tracks. */
export function sequenceWithTracks(project: ResolvedProject, name?: string): ResolvedSequence {
  const withTracks = project.sequences.filter((s) => s.tracks.length > 0);
  const q = name?.toLowerCase();
  const seq = q ? (withTracks.find((s) => sequenceLabel(s).toLowerCase() === q) ?? withTracks.find((s) => sequenceLabel(s).toLowerCase().includes(q))) : withTracks[0];
  if (!seq) throw new Error(q ? `no sequence with tracks matching "${name}"` : "no sequence with tracks");
  return seq;
}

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

/** A track's own alignment paired with its text: TRACK time, by definition of a track. */
const trackWordsOf = (taus: Tau[], alignment: RawWord[]): TrackWord[] =>
  formattedWordsForTrack(taus, alignment);

/**
 * Resolve a raw Descript document into typed structures.
 *
 * Returns pointers into the original doc (not copies) — mutations go straight
 * through to the underlying document.
 *
 * `doc` may be an immer draft being edited: the words are read off its plain values
 * (lib/plain.ts), the edits made so far included.
 *
 *  `lazyWords` — pair text with timing (formattedWords, for every track, sequence and
 *  composition) only when something reads it. That pairing is two thirds of a resolve on a
 *  long project, and a batch that makes many track edits before one rebuild (the spread batch)
 *  never reads it in between. */
export function resolveProject(
  doc: DescriptDocument,
  opts?: { lazyWords?: boolean; scope?: SequenceScope },
): ResolvedProject {
  const lazyWords = !!opts?.lazyWords;
  // `scope`: resolve as if every twin of a chosen sequence were not there (lib/sequence-twins.ts).
  const scope = opts?.scope;
  const drops = scopeDrops(doc, scope);
  const mediaRefs = doc.mediaLibrary?.mediaRefs || [];
  const seqScenes = doc.sequenceScenes || [];
  const transcripts = doc.transcripts || [];

  // Clean degenerate alignment data (corrupt word endTimes from upstream STT)
  // once at load time so all downstream consumers see sane bounds.
  for (const ref of mediaRefs) {
    const a = ref.voiceover?.metadata?.alignment;
    if (a && alignmentNeedsClamp(plainOf(a))) clampAlignmentEndTimes(a);
  }

  // Heal any non-integer tauAnchor.location values from legacy reanchor.
  clampComponentLocations(doc);

  // Build tracks: pair each sequenceScene with its transcript and mediaRef
  const tracks: ResolvedTrack[] = [];
  for (const scene of seqScenes) {
    if (drops.sceneIds.has(scene.id)) continue;
    // Non-co-timed tracks have a leading spacer before the first audio tau — use
    // the first tau that actually carries audio, not blindly taus[0].
    const refId = scene.timeline?.superTau?.taus
      ?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    if (!refId) continue;

    const mediaRef = mediaRefs.find((r) => r.id === refId);
    if (!mediaRef) continue;

    const alignment = mediaRef.voiceover?.metadata?.alignment;
    if (!alignment || alignment.length === 0) continue;

    const transcript = transcripts.find((t) => {
      const tRefId = t.timeline?.superTau?.taus?.find((tau) => tau.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
      return tRefId === refId;
    });
    if (!transcript) continue;

    const taus = scene.timeline.superTau.taus;
    // A source ref's alignment is the recording's own words (layer 1).
    const raw = asRawWords(alignment);
    const words = () => trackWordsOf(plainOf(taus), plainOf(raw));
    if (lazyWords) {
      const t = { scene, transcript, mediaRef: trackRef(mediaRef), alignment: raw } as ResolvedTrack;
      lazyProp(t, "formattedWords", words);
      tracks.push(t);
    } else {
      tracks.push({ scene, transcript, mediaRef: trackRef(mediaRef), alignment: raw, formattedWords: words() });
    }
  }

  // Find all sequences (combined refs): mediaRefs with audio.trackSceneIds
  const sequences: ResolvedSequence[] = [];
  const combinedRefs = mediaRefs.filter((r: MediaRef) => r.audio?.trackSceneIds && r.audio.trackSceneIds.length > 0 && !drops.seqRefIds.has(r.id));
  for (const combinedRef of combinedRefs) {
    const alignment = combinedRef.voiceover?.metadata?.alignment;
    const transcript = transcripts.find((t) => {
      const tRefId = t.timeline?.superTau?.taus?.[0]?.audioSegment?.mediaRefId;
      return tRefId === combinedRef.id;
    });
    if (transcript && alignment && alignment.length > 0) {
      // Resolve constituent tracks from trackSceneIds
      const trackSceneIds = new Set(combinedRef.audio!.trackSceneIds);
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
        const wordsAreDerived = seqFormattedWords.length === 0;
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
    let duration = 0;
    const sourceRefs = new Map<string, MediaRef>();
    for (const tau of taus) {
      duration += renderedDuration(tau.audioSegment);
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
