/**
 * resolve-formatted-words.ts — Compute FormattedWord[] for tracks and sequences.
 *
 * Track level: composes resolvedAlignmentForTrack + pairTextWithAlignment.
 * Sequence level: remaps per-track words from source→sequence time via taus, then merges.
 *
 * Lives in lib/ (not lib/text/) because it imports from both text/ and
 * active-words.
 */

import { asSeq, plus, refAsSeq, refAsTrack, type RefT, type SeqT, type TrackT } from "./clock-types.js";
import { asTrackWords, asSeqWords, rawStandIns, type RawWord, type TrackWord, type SeqWord } from "./text-layer.js";
import type { AlignmentWord, AudioEnergies, FormattedWord, ResolvedSequence, Tau, TrackTau } from "./types.js";
import { resolvedAlignmentForTrack } from "./active-words.js";
import { WORD_OCCUPANCY, wordSliceIndex } from "./word-slice.js";
import { pairTextWithAlignment, renderFormattedWords } from "./text/formatted-word.js";
import { clip, isActiveAudioTau, outOf, playsInPlace, toSource, trackSegs, clockShift, outEnd, type TrackSeg, AT_EDGE, playsInstant } from "./coordinate-clock.js";
import { appRollup, type RollWord } from "./text/app-rollup.js";
import { formattedWordsForTau, sliceFormattedWords } from "./text/resolve-formatted-words.js";
import { getOrMake, must } from "./maps.js";
import { WordPlaces } from "./store/stored-word.js";

/** Once per clip per process: the resolver runs on every load and relint, so a drifted clip
 *  would otherwise log on each. Silent under vitest (fixtures drift on purpose). */
const warnedUnpaired = new Set<string>();
/** An env var, or undefined in the browser: the FST client bundles this file and has no `process`. */
const env = (name: string): string | undefined => (typeof process === "undefined" ? undefined : process.env[name]);
function warnUnpairedOnce(tauId: string | undefined, wordCount: number, err: unknown): void {
  const key = tauId ?? "?";
  if (warnedUnpaired.has(key) || env("VITEST")) return;
  warnedUnpaired.add(key);
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`formattedWordsForTrack: clip ${key.slice(0, 8)} text does not pair; using its ${wordCount} raw alignment words — ${msg}`);
}

/** A track's words: its clips' text paired with the recording's alignment. Each audio clip's
 *  text is paired with the recording's active words in its span [offset, offset + duration],
 *  and the clips' words are joined in order. One of the two places words are first branded
 *  (lib/text-layer.ts). */
export function formattedWordsForTrack(taus: TrackTau[], alignment: RawWord[]): TrackWord[] {
  return asTrackWords(pairClipTexts(taus, alignment));
}

/** A sequence's words as stored: its combined transcript's text paired with the combined
 *  alignment. The other place words are first branded. It pairs exactly as a track does,
 *  including the drift fallback to raw alignment words for a clip whose text does not pair. */
export function sequenceWordsFromStored(transcriptTaus: Tau<SeqT>[], combinedAlignment: AlignmentWord<SeqT>[]): SeqWord[] {
  // Strict: a stored combined text that does not pair gives NO words, so the caller derives
  // them from the tracks and marks the sequence (`wordsAreDerived`: the seq-text-unpairable
  // lint, and `dump --sequence` refusing). With a track's fallback to the raw words here, that
  // mark could never be set, and a damaged sequence read as a plain unpunctuated transcript.
  return asSeqWords(pairClipTexts(transcriptTaus, combinedAlignment, true));
}

/** One clip's crossing from raw words to track words: its text paired with the raw words its
 *  span holds, or — where the text does not pair — those raw words standing in (rawStandIns).
 *  Drift: the words are still real — the recording says them — so keep them with the raw
 *  alignment spelling (no punctuation) rather than drop them. This is what Descript's own `tq`
 *  auto-correction does when it rewrites a drifted clip from the slice. The stand-ins end the
 *  clip's paragraph, as a clip's text does ("\n" on its last word), so the track words and the
 *  roll-up break where a paired clip would. */
function pairClip<C extends RefT>(text: string, words: AlignmentWord<C>[]): { words: FormattedWord<C>[]; drifted: boolean; err?: unknown } {
  try {
    return { words: pairTextWithAlignment(text, words), drifted: false };
  } catch (err) {
    const standIns = rawStandIns(words);
    if (standIns.length > 0) standIns[standIns.length - 1].trailing = "\n"; // a clip's text ends its paragraph
    return { words: standIns, drifted: true, err };
  }
}

/** A source transcript's text for a recording: `text` re-rendered against the recording's
 *  words, or — where it does not pair — the raw words standing in (pairClip), so the transcript
 *  is never empty against a real alignment. `err` is the pairing error, for the caller to warn. */
export function sourceTranscriptText(text: string, alignment: AlignmentWord<TrackT>[]): { text: string; drifted: boolean; err?: unknown } {
  const { words, drifted, err } = pairClip(text, alignment);
  return { text: renderFormattedWords(words), drifted, err };
}

/** Pair each clip's text against the alignment words under it — the layer-free core of the
 *  two above. */
function pairClipTexts<C extends RefT>(
  taus: Tau<C>[],
  alignment: AlignmentWord<C>[],
  strict = false,
): FormattedWord<C>[] {
  const resolved = resolvedAlignmentForTrack(taus, alignment);
  if (resolved.length === 0) return [];
  const wordsIn = wordSliceIndex(resolved);

  const result: FormattedWord<C>[] = [];

  for (const tau of taus) {
    if (!isActiveAudioTau(tau)) continue;

    const { offset, duration } = tau.audioSegment;
    const words = wordsIn(offset, plus(offset, duration));
    if (words.length === 0) continue;

    const { words: paired, drifted, err } = pairClip(tau.text.string, words);
    if (drifted) {
      if (strict) return [];
      // Drift (pairClip). Dropping the words was how a spread's split of an unpairable
      // clip carved "\n" text pieces and lost ~13k words from the combined alignment
      // (observed 2026-10-23): every consumer saw a clip with no words, and nothing said so.
      // The tau-text-drift lint still flags the clip; this just stops the loss cascading.
      warnUnpairedOnce(tau.id, words.length, err);
    }
    // The last word of a tau's text may have empty `trailing` (no whitespace
    // after the final token). When that tau is followed by another audio tau
    // (separated by a spacer or just adjacent), concatenating without a
    // separator produces text like "worldgoodbye". Ensure cross-tau boundaries
    // always have a separator before pushing.
    if (paired.length > 0 && result.length > 0) {
      const prev = result[result.length - 1];
      if (prev.trailing === "") prev.trailing = " ";
    }
    result.push(...paired);
  }

  // Clear trailing on the last word (match renderFormattedWords convention)
  if (result.length > 0) {
    result[result.length - 1].trailing = "";
  }

  return result;
}

/**
 * Remap formattedWords from source time to track timeline position.
 *
 * Walk taus sequentially to build cumulative positions. For each word,
 * find the audio tau that covers it (by source time range) and compute:
 *
 *   sequenceTime = P + (S - O) / speed
 *
 * where P = cumulative position, O = audioSegment.offset, S = source time.
 *
 * For the common case (one tau, offset=0, position=0, speed=1), this is
 * identity — no allocation, returns the input array.
 */
// The tau position map lives in coordinate-clock.ts as `trackSegs(taus): TrackSeg[]`
// (Seg.outStart = position, srcStart = offset, srcEnd = end, plus speed; posEnd =
// outEnd(seg)). The three transforms below are thin folds over it.

/**
 * Convert a sequence-time value to source time using the given track's tau list.
 * Inverse of the forward remap: `sourceTime = offset + (seqTime - position) * speed`.
 * Returns null if seqTime falls in a spacer (no audio tau covers it).
 */
export function seqTimeToSourceTime(seqTime: SeqT, taus: TrackTau[]): TrackT | null {
  return toSource(trackSegs(taus), seqTime)?.t ?? null;
}

/** A source slice to read for a sequence-time window, placed `outStart` seconds
 * from the window start. */
export type SeqWindowSlice = { /** seconds into the window */ outStart: number; srcStart: TrackT; srcEnd: TrackT };

/**
 * Decompose a sequence-time window [s0,s1] (for a standalone ref, its own time) into the source slices to read, each
 * positioned within the output window. Audio taus contribute slices; spacers and
 * inter-tau gaps (cuts) contribute nothing, so those regions stay silent. An empty
 * tau list is identity (source time == sequence time), matching the standalone-ref
 * convention.
 *
 * This is the *windowed* analogue of seqTimeToSourceTime. Mapping a single endpoint
 * is undefined inside a spacer (returns null), and the old `?? s0` fallback then read
 * an inverted/empty source range — blanking the fold lane wherever a window straddled
 * a spacer→audio edge. Mapping the whole span instead yields a correctly-placed,
 * silence-padded slice for exactly the audio sub-range.
 */
export function seqWindowSlices(s0: RefT, s1: RefT, taus: TrackTau[]): SeqWindowSlice[] {
  if (s1 <= s0) return [];
  const segs = trackSegs(taus);
  if (segs.length === 0) return [{ outStart: 0, srcStart: refAsTrack(s0), srcEnd: refAsTrack(s1) }]; // identity: a standalone ref's window is on its recording's own clock
  // clip re-bases outStart to (a - s0) and scales source by speed — same as the old
  // inline fold; drop refId/speed to match the SeqWindowSlice shape.
  return clip(segs, refAsSeq(s0), refAsSeq(s1)).map(s => ({ outStart: s.outStart, srcStart: s.srcStart, srcEnd: s.srcEnd })); // a track of a sequence: the window is on the sequence
}

/** A word after remapToSequenceTime: the same word, its times now on the sequence clock. */
export type Sequenced<T> = Omit<T, "startTime" | "endTime"> & { startTime: SeqT; endTime: SeqT };

/**
 * How much later than on the recording a word no clip plays would be heard: the shift of the clips
 * either side of it, when they agree (it was silenced, and the silence is as long as what it took).
 * Null when they do not: what is around it was moved or cut, and the word has no place left.
 */
function shiftInSilence(segs: TrackSeg[], w: { startTime: TrackT; endTime: TrackT }, eps: number): number | null {
  let before: TrackSeg | undefined, after: TrackSeg | undefined;
  for (const s of segs) {
    if (s.srcEnd <= w.startTime + eps && (!before || s.srcEnd > before.srcEnd)) before = s;
    if (s.srcStart >= w.endTime - eps && (!after || s.srcStart < after.srcStart)) after = s;
  }
  const shifts = [before && clockShift(outEnd(before), before.srcEnd), after && clockShift(after.outStart, after.srcStart)].filter((x) => x !== undefined);
  if (shifts.length === 0 || shifts.some((x) => Math.abs(x - shifts[0]) > eps)) return null;
  const start = asSeq(w.startTime + shifts[0]);
  return start >= -eps && !toSource(segs, start) ? shifts[0] : null;
}

/** The clip that holds a word (lib/word-slice.ts): most of it plays there. Cut in exact halves, the later one. */
function holderOf(segs: TrackSeg[], w: { startTime: TrackT; endTime: TrackT }): TrackSeg | undefined {
  const half = (w.endTime - w.startTime) * WORD_OCCUPANCY;
  let halved: TrackSeg | undefined;
  for (const s of segs) {
    const inside = Math.min(w.endTime, s.srcEnd) - Math.max(w.startTime, s.srcStart);
    if (inside > half) return s;
    if (inside === half && inside > 0) halved = s;
  }
  return halved;
}

/** A track's words on the sequence's clock: where its clips play them, or in the silence that
 *  took them (`shiftInSilence`). A word with neither has no sequence time and is left out. */
export function remapToSequenceTime<T extends { startTime: TrackT; endTime: TrackT }>(words: T[], taus: TrackTau[]): Sequenced<T>[] {
  if (words.length === 0) return [];

  const segs = trackSegs(taus);

  // Identity: every clip plays at its own source time, at speed 1 — a co-timed track whose audio
  // was never moved (or was split, or cut with length-matching spacers). Return the words untouched.
  //
  // A track's clips play back to back from 0, so a first clip taken from partway into the
  // recording plays at 0, not at its source time — as the app's roll-up places it. (This used to
  // be called identity too — "a lone offset>0 tau is still identity" — which only our synthetic
  // fixtures relied on: every real track starts at source 0.) Any spacer that doesn't match the
  // source gap, pure cut, reorder or speed change breaks identity the same way (the guest-displacement
  // bug was a pure cut left at source time).
  if (playsInPlace(segs, AT_EDGE)) {
    return words as unknown as Sequenced<T>[]; // the two clocks are one here
  }
  return words.flatMap((w): Sequenced<T>[] => {
    // The clip that holds the word is the one the roll-up takes it from. A word no clip holds goes
    // to the clip playing its start (one starting there before one ending there).
    const holder = holderOf(segs, w);
    if (holder && w.startTime < holder.srcStart - AT_EDGE) return [{ ...w, startTime: holder.outStart, endTime: outOf(holder, w.endTime) }];
    const s = holder || segs.find(s => playsInstant(s, w.startTime))
      || segs.find(s => Math.abs(w.startTime - s.srcStart) < AT_EDGE);
    if (!s) {
      // A clip whose head trims into the word (it starts a few ms after the word does) still
      // plays it — formattedWordsForTrack keeps any word a clip overlaps. Place it at the
      // clip's start, as the app does; left at source time it lands wherever the track's shift
      // puts it (observed: "frustrating" 10 s early, inside a spacer).
      const h = segs.find(s => w.startTime < s.srcStart && w.endTime > s.srcStart + AT_EDGE);
      if (h) return [{ ...w, startTime: h.outStart, endTime: outOf(h, w.endTime) }];
      const shift = shiftInSilence(segs, w, AT_EDGE);
      if (shift === null) return [];
      return [Math.abs(shift) < AT_EDGE ? w as unknown as Sequenced<T> : { ...w, startTime: asSeq(w.startTime + shift), endTime: asSeq(w.endTime + shift) }];
    }

    if (playsInPlace([s], 0)) return [w as unknown as Sequenced<T>];
    return [{ ...w, startTime: outOf(s, w.startTime), endTime: outOf(s, w.endTime) }];
  });
}

/**
 * A sequence's combined words from its tracks: sequenceRollup, the one roll-up. Every track must
 * carry its recording's word timings; a track without them throws. (`formattedWords` is accepted
 * and ignored: the roll-up pairs each clip's text with the timings itself.)
 */
export function formattedWordsForSequence(
  tracks: { formattedWords?: TrackWord[]; taus: TrackTau[]; energies?: AudioEnergies; alignment: RawWord[] }[],
): SeqWord[] {
  if (tracks.length === 0) return [];
  const missing = tracks.findIndex((t) => !t.alignment);
  if (missing >= 0) {
    // There is one roll-up and it needs the recording's word timings. A track without them is a
    // broken input, not a case to merge some other way: say so instead of writing a different text.
    throw new Error(`roll-up: track ${missing} has no word timings (its recording's alignment); the sequence text cannot be built`);
  }
  return sequenceRollup(tracks.map((t) => ({ taus: t.taus, alignment: t.alignment, energies: t.energies })));
}

// ─── Energy helpers ────────────────────────────────────────────────────────
//
// Decodes Descript's stored RMS energy data (mediaRef.audio.energies) and
// computes mean energy over a time range. Matches Descript's Wx function
// from module 91744 (chunk 9937, hash 378512d4, captured Feb 2025).
//
// Energy format: Uint16Array chunks, base64-encoded, at `hz` samples/second
// (typically 10hz = 100ms windows). Values range 0–65535.

interface DecodedRms {
  rms: Float64Array;
  hz: number;
}

/** Decode AudioEnergies into a flat RMS array. */
export function decodeRms(energies: AudioEnergies): DecodedRms | null {
  const { hz, rmsValuesEncoded: chunks } = energies;
  if (!chunks?.length || !hz) return null;

  const last = chunks[chunks.length - 1];
  const totalSamples = last.offset + last.length;
  const rms = new Float64Array(totalSamples);
  for (const chunk of chunks) {
    const bytes = atob(chunk.rmsValuesEncoded); // not Buffer: the editor's page runs this too
    for (let i = 0; i < chunk.length && 2 * i + 1 < bytes.length; i++) {
      rms[chunk.offset + i] = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8); // low byte first
    }
  }
  return { rms, hz };
}

// ─── The roll-up ─────────────────────────────────────────────────────────────
//
// Every sequence roll-up is sequenceRollup: the port of the Descript app's merge
// (lib/text/app-rollup.ts) on our inputs, energy at its true time, silence never swallowing a word
// (rule 3, docs/app-rollup.md).
// There is one roll-up and no switch for it: the text a check compares against never depends on
// the environment.

/** Descript's energy rate for sequence roll-ups (module 119104 `gV`). */
export const ROLLUP_HZ = 10;
/** Gap filler the app lays between a clip's words (module 157283 `te`). */
const PLACEHOLDER_STEP = 0.25;

/**
 * The roll-up rule our text is written under. 1: the app's own (energy truncated clip by clip,
 * word times as summed). 2: ours — energy at its true sequence time, word clock to the
 * microsecond, the Filler flag honoured (docs/app-rollup.md "Our rule"). 3: as 2, and a silent
 * placeholder never swallows a real word (docs/app-rollup.md "Words the merge leaves out"). A project's text says
 * which rule wrote it through the commit note of the full rebuild that adopted it
 * (`descript edit adopt-rollup`, lib/episode/rollup-version.ts).
 */
export const ROLLUP_VERSION = 3;

/**
 * How the merge's energy is laid along a track (rollupInputs):
 *   "true-time"       ours: each clip's samples at the clip's true place on the word clock.
 *   "app-truncating"  the app's: each clip gets trunc(duration·hz) samples, copied end to end, so
 *                     every clip whose length is not a whole number of tenths pulls all later
 *                     energy on its track early; and its merge lets silence swallow a word
 *                     (appRollup silenceSwallows). Kept ONLY for tests that pin the app-written
 *                     fixtures (test/app-breaks.test.ts); the lint rule app-energy-layout
 *                     fails if anything under lib/, cli/ or client/ asks for it.
 */
export type EnergyLayout = "true-time" | "app-truncating";

/** The track word a word of the roll-up is: `seq.tracks[track].formattedWords[index]`. */
export interface WordOrigin {
  readonly track: number;
  readonly index: number;
}

export type SeqRollWord = RollWord & { fw?: FormattedWord; origin?: WordOrigin };

/**
 * A word of a sequence's text as the track word it is: text and speaker as the sequence has them, its
 * times the track's own (so what is made of it needs no way back from the sequence's clock). There is no
 * sequence word of this type without the track word behind it.
 */
export type PickedWord = TrackWord & {
  readonly origin: WordOrigin;
  readonly own: TrackWord;
  /** when the sequence says it */
  readonly at: SeqT;
  /** the track clip that plays it there */
  readonly clip: string;
};

/** The words of a sequence's stored text, each with the track word it is. `strays`: words of the
 *  text that no track says at that time, so the text is not a merge of these tracks. */
export function pickedWords(seq: ResolvedSequence): { picked: PickedWord[]; strays: SeqWord[] } {
  // Every word the merge was given, chosen or not: the stored choice may be the app's, or an older rule's.
  // By speaker first: two people can say one word at one time. A stored word can lack its speaker.
  type Behind = Pick<PickedWord, "origin" | "clip">;
  const gone = new Set<Behind>(), all = new WordPlaces(gone), bySpeaker = new Map<string, WordPlaces<Behind>>();
  const speakerOf = (w: FormattedWord) => w.speaker?.speakerId ?? "";
  for (const { alignment } of rollupInputs(rollupTracksOf(seq).map(({ taus, alignment }) => ({ taus, alignment })))) {
    for (const { word, startTime, endTime, fw, origin, clip = "" } of alignment) {
      if (!fw || !origin) continue;
      const behind: Behind = { origin, clip };
      for (const words of [all, getOrMake(bySpeaker, speakerOf(fw), () => new WordPlaces(gone))]) words.add({ bare: word, startTime, endTime }, behind);
    }
  }
  const picked: PickedWord[] = [], strays: SeqWord[] = [];
  for (const [i, w] of seq.formattedWords.entries()) {
    // a word that ends where the next one starts can be a longer one of its track
    const cut = seq.formattedWords[i + 1]?.startTime === w.endTime;
    const behind = bySpeaker.get(speakerOf(w))?.take(w) ?? all.take(w) ?? (cut ? bySpeaker.get(speakerOf(w))?.take(w, true) ?? all.take(w, true) : undefined);
    if (!behind) {
      strays.push(w);
      continue;
    }
    const own = seq.tracks[behind.origin.track].formattedWords[behind.origin.index];
    picked.push({ ...own, formatted: w.formatted, trailing: w.trailing, speaker: w.speaker, ...behind, own, at: w.startTime });
  }
  return { picked, strays };
}

/**
 * The roll-up, for one sequence: the input builder (rollupInputs, after the app's module
 * 157283 `de`) and the app's merge (lib/text/app-rollup.ts). Per track, clip by clip along its
 * timeline: the clip's words (paired with its text, as formattedWordsForTrack does) with 0.25 s
 * placeholders in the gaps, clamped to the clip, in sequence time; and the clip's RMS at 10 Hz
 * with its gain applied. A blocked clip takes no time at all (as in the app).
 */
export function sequenceRollup(
  tracks: RollupTrack[],
  /** Filled with each kept word's clip, `<track index>:<clip id>` (lib/sequence-breaks.ts). */
  clipsOut?: string[],
  /** Tests of the app's own rule only (EnergyLayout). */
  layout: EnergyLayout = "true-time",
): SeqWord[] {
  // The app-written fixtures replay under the app's whole rule: its energy layout and its silence that swallows words.
  const picks = appRollup(rollupInputs(tracks, layout), { hz: ROLLUP_HZ, silenceSwallows: layout === "app-truncating" });
  if (clipsOut) for (const { word } of picks) clipsOut.push(word.clip ?? "");
  const out: FormattedWord[] = picks.map(({ word }) => ({ ...must(word.fw, "word behind a rolled-up word"), startTime: word.startTime, endTime: word.endTime }));
  for (let i = 0; i < out.length; i++) out[i].trailing = ourSeparator(out[i], out[i + 1]);
  return asSeqWords(out); // the roll-up: track words → sequence words
}

/** Our separator after a rolled-up word (`next` the next rolled-up word): "\n" at a speaker
 *  change, else the track's own spacing after the word ("" → " "), "" after the last word.
 *  Deliberately not the app's join rule (appJoinRule, lib/text/app-rollup.ts): a cut on a
 *  speaker's own track runs the sentence on, and the speaker's own paragraph break stays where
 *  another track's silent placeholder interrupts the run (docs/document-format.md "Paragraph
 *  breaks"). */
export function ourSeparator(w: FormattedWord, next: FormattedWord | undefined): string {
  if (!next) return "";
  if (w.speaker?.speakerId && next.speaker?.speakerId && w.speaker.speakerId !== next.speaker.speakerId) return "\n";
  return w.trailing === "" ? " " : w.trailing;
}

/** A track clip's words: its text paired with the slice of its track's words it plays (the
 *  track-layer counterpart of compClipWords). undefined for a spacer, script or blocked clip,
 *  an empty slice, or text that does not pair. */
export function trackClipWords(tau: TrackTau, trackWords: TrackWord[]): TrackWord[] | undefined {
  const paired = formattedWordsForTau(tau, trackWords);
  return paired && asTrackWords(paired);
}

/** A track clip's words, or — when its text does not pair — the track's words for its span.
 *  Callers check the clip has an audio segment. */
export function trackClipWordsOrSlice(tau: TrackTau, trackWords: TrackWord[]): TrackWord[] {
  const a = must(tau.audioSegment, `audio on clip ${tau.id}`);
  return trackClipWords(tau, trackWords) ?? sliceFormattedWords(trackWords, a.offset, a.duration);
}

/** A roll-up's input, per track: its clips, its recording's words and the recording's energy. */
export type RollupTrack = { taus: TrackTau[]; alignment: RawWord[]; energies?: AudioEnergies };

/** A sequence's tracks as the roll-up reads them. */
export const rollupTracksOf = (seq: ResolvedSequence): RollupTrack[] =>
  seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies }));

/** A sequence rolled up from its tracks' clips and recordings, the way a rebuild does it. */
export function rollUpTracks(tracks: RollupTrack[]): SeqWord[] {
  return formattedWordsForSequence(tracks);
}

/** The Filler flag on a recording's word (`attrs` bit 4, set by Descript's transcription). */
export const FILLER_ATTR = 4;

/** Word times on the roll-up's clock, to the microsecond. A clip split anywhere re-sums the
 *  clock for everything after it on the track, and the merge breaks ties by `===` and `<`: left
 *  as summed, every later word moves by float noise and a pick can flip minutes away from the
 *  edit. Rounded, a split that removes nothing leaves every later time exactly as it was. */
const toMicros = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Float noise allowed at a clip's edge, in samples (0.3 · 10 can read as 2.9999999…). */
const EDGE_EPS = 1e-6;

/**
 * The merge's per-track input (after the app's module 157283 `de`): words + placeholders and
 * energies, in sequence time.
 *
 * Energy ("true-time"): the clock is the words' own, `m` (blocked clips take no time). Sequence
 * sample j covers [j/hz, (j+1)/hz); it belongs to the clip whose span holds its START (a clip's
 * last, partial sample included; gaps stay 0) and reads the source sample holding that start,
 * floor(offset·hz + j − m·hz). A clip split that removes nothing moves no later sample.
 *
 * Invariant (test/rollup-energy-layout.test.ts): where every clip's offset·hz and duration·hz
 * are whole, this is byte-identical to the app's layout — m·hz is the app's write cursor at
 * every clip, so the slots are the same, and floor(offset·hz + i) is the app's trunc(offset·hz) + i.
 * The array is never shorter than the word clock: max(Σ trunc(duration·hz), ceil(m_end·hz)).
 */
export function rollupInputs(
  tracks: RollupTrack[],
  /** Tests of the app's own rule only (EnergyLayout). */
  layout: EnergyLayout = "true-time",
  /** Words to take for not there: what the merge gives had they not been said. */
  without?: (origin: WordOrigin) => boolean,
): { alignment: SeqRollWord[]; energies?: Uint16Array }[] {
  const ours = layout === "true-time";
  const t6 = ours ? toMicros : (x: number) => x;
  return tracks.map((t, ti) => {
    const resolved = resolvedAlignmentForTrack(t.taus, t.alignment);
    const wordsIn = wordSliceIndex(resolved);
    const rms = t.energies ? decodeRms(t.energies) : null;
    const lens = t.taus.map((tau) => Math.trunc((tau.audioSegment?.duration ?? 0) * ROLLUP_HZ));
    let total = lens.reduce((a, b) => a + b, 0);
    if (ours) {
      const mEnd = t.taus.reduce((a, tau) => a + (tau.isBlocked ? 0 : tau.audioSegment?.duration ?? 0), 0);
      total = Math.max(total, Math.ceil(mEnd * ROLLUP_HZ - EDGE_EPS));
    }
    const energies = rms && rms.hz === ROLLUP_HZ ? new Uint16Array(total) : undefined;
    const words: SeqRollWord[] = [];
    let m = 0, v = 0, index = 0; // index: along the track's formattedWords, which pairs the same clips in the same order
    t.taus.forEach((tau, i) => {
      if (tau.isBlocked) return;
      const seg = tau.audioSegment;
      const dur = seg?.duration ?? 0;
      const end = m + dur;
      if (seg?.mediaRefId && !tau.isScriptClip) {
        // Drift rolls up the clip's RAW alignment words (pairClip), as formattedWordsForTrack
        // does. Placeholders only (the old fallback) dropped every word of the clip from the
        // combined transcript: a drifted 96-word clip on one project took ~70 words out of the
        // sequence on each re-roll (2026-10-29).
        const raw = wordsIn(seg.offset, plus(seg.offset, dur));
        const paired = pairClip(tau.text.string, raw).words;
        // The Filler flag (ours only), by the raw word each paired word stands on (pairing skips
        // punctuation-only raw words, so by time, not by index). The app's merge reads it too,
        // but the app build that wrote the 112/116 fixtures did not act on it: honoured there, the
        // "app-truncating" replay drifts from their stored text (2/2 → 16/20 words), while the
        // ui-edit fixture's later re-roll matches only with it (docs/app-rollup.md).
        const filler = new Set(raw.filter((w) => ((w.attrs ?? 0) & FILLER_ATTR) !== 0).map((w) => `${w.startTime}|${w.endTime}`));
        const toSeq = (w: SeqRollWord): SeqRollWord => ({ ...w, startTime: t6(Math.max(w.startTime - seg.offset + m, m)), endTime: t6(Math.min(w.endTime - seg.offset + m, end)) });
        const clip = `${ti}:${tau.id}`;
        const ph = (s: number): SeqRollWord => toSeq({ word: "<PLACEHOLDER>", startTime: s, endTime: s + PLACEHOLDER_STEP, placeholder: true, clip });
        let at: number = seg.offset;
        paired.forEach((fw, pos) => {
          const origin = { track: ti, index: index++ };
          if (without?.(origin)) return;
          for (let e: number = at; e + PLACEHOLDER_STEP < fw.startTime; e += PLACEHOLDER_STEP) words.push(ph(e));
          const isFiller = ours && filler.has(`${fw.startTime}|${fw.endTime}`);
          words.push(toSeq({ word: fw.bare, startTime: fw.startTime, endTime: fw.endTime, fw, origin, clip, pos, sep: fw.trailing, ...(isFiller ? { filler: true } : {}), ...(fw.flags?.tag?.category === "bleed" ? { bleed: true } : {}) }));
          at = fw.endTime;
        });
        for (; at + PLACEHOLDER_STEP < seg.offset + dur; at += PLACEHOLDER_STEP) words.push(ph(at));
        if (energies && rms) {
          const n = Math.trunc(seg.offset * ROLLUP_HZ);
          const o = Math.trunc((seg.offset + dur) * ROLLUP_HZ) + 1;
          const gain = seg.gain ?? 1;
          if (ours) {
            const mh = m * ROLLUP_HZ;
            const oh = seg.offset * ROLLUP_HZ;
            const j1 = Math.min(Math.ceil(end * ROLLUP_HZ - EDGE_EPS), energies.length);
            for (let j = Math.max(0, Math.ceil(mh - EDGE_EPS)); j < j1; j++) {
              const k = Math.floor(oh + (j - mh) + EDGE_EPS);
              if (k >= o || k >= rms.rms.length) break;
              energies[j] = rms.rms[k] * gain;
            }
          } else {
            const a = Math.min(n + lens[i], n + (energies.length - v), o, rms.rms.length);
            for (let k = n; k < a; k++) energies[v + k - n] = rms.rms[k] * gain;
          }
        }
      }
      m = end;
      v += lens[i];
    });
    return { alignment: words, energies };
  });
}
