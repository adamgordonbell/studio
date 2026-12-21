/**
 * resolve-formatted-words.ts — Compute FormattedWord[] for tracks and sequences.
 *
 * Track level: composes resolvedAlignmentForTrack + pairTextWithAlignment.
 * Sequence level: remaps per-track words from source→sequence time via taus, then merges.
 *
 * Lives in lib/ (not lib/text/) because it imports from both text/ and
 * refresh-composition.
 */

import type { SeqT } from "./clock-types.js";
import { asTrackWords, asSeqWords, rawStandIns, type RawWord, type TrackWord, type SeqWord } from "./text-layer.js";
import type { AlignmentWord, AudioEnergies, FormattedWord, ResolvedSequence, Tau } from "./types.js";
import { resolvedAlignmentForTrack, activeWordsIndex } from "./refresh-composition.js";
import { pairTextWithAlignment, mergeFormattedWords, renderFormattedWords } from "./text/formatted-word.js";
import { resolve, resolveAll, toSource, clip, outEnd, type Seg } from "./coordinate-clock.js";
import { appRollup, type RollWord } from "./text/app-rollup.js";
import { formattedWordsForTau, sliceFormattedWords } from "./text/resolve-formatted-words.js";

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
export function formattedWordsForTrack(taus: Tau[], alignment: RawWord[]): TrackWord[] {
  return asTrackWords(pairClipTexts(taus, alignment));
}

/** A sequence's words as stored: its combined transcript's text paired with the combined
 *  alignment. The other place words are first branded. It pairs exactly as a track does,
 *  including the drift fallback to raw alignment words for a clip whose text does not pair. */
export function sequenceWordsFromStored(transcriptTaus: Tau[], combinedAlignment: AlignmentWord[]): SeqWord[] {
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
function pairClip(text: string, words: AlignmentWord[]): { words: FormattedWord[]; drifted: boolean; err?: unknown } {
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
export function sourceTranscriptText(text: string, alignment: AlignmentWord[]): { text: string; drifted: boolean; err?: unknown } {
  const { words, drifted, err } = pairClip(text, alignment);
  return { text: renderFormattedWords(words), drifted, err };
}

/** Pair each clip's text against the alignment words under it — the layer-free core of the
 *  two above. */
function pairClipTexts(
  taus: Tau[],
  alignment: AlignmentWord[],
  strict = false,
): FormattedWord[] {
  const resolved = resolvedAlignmentForTrack(taus, alignment);
  if (resolved.length === 0) return [];
  const wordsIn = activeWordsIndex(resolved);

  const result: FormattedWord[] = [];

  for (const tau of taus) {
    if (!tau.audioSegment?.mediaRefId) continue;
    if (tau.isScriptClip) continue;
    if (tau.isBlocked) continue;

    const { offset, duration } = tau.audioSegment;
    const words = wordsIn(offset, offset + duration);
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
// The tau position map lives in coordinate-clock.ts as `resolve(taus): Seg[]`
// (Seg.outStart = position, srcStart = offset, srcEnd = end, plus speed; posEnd =
// outEnd(seg)). The three transforms below are thin folds over it.

/**
 * Convert a sequence-time value to source time using the given track's tau list.
 * Inverse of the forward remap: `sourceTime = offset + (seqTime - position) * speed`.
 * Returns null if seqTime falls in a spacer (no audio tau covers it).
 */
export function seqTimeToSourceTime(seqTime: number, taus: Tau[]): number | null {
  const EPS = 0.001;
  const segs = resolve(taus);
  // Half-open [outStart, outEnd) — mirror the forward remap's `< end - EPS` so a
  // point sitting exactly on tau N+1's start belongs to N+1, not N. (A `+EPS` on
  // the high end here let boundary points fall into the *previous* tau, landing
  // playback up to ~0.9s early at trimmed-cut boundaries on non-co-timed tracks.)
  const s = segs.find(s => seqTime >= s.outStart - EPS && seqTime < outEnd(s))
    ?? segs.find(s => Math.abs(seqTime - s.outStart) < EPS);
  if (!s) return null;
  return s.srcStart + (seqTime - s.outStart) * s.speed;
}

/** A source slice to read for a sequence-time window, placed `outStart` seconds
 * from the window start. */
export type SeqWindowSlice = { outStart: number; srcStart: number; srcEnd: number };

/**
 * Decompose a sequence-time window [s0,s1] into the source slices to read, each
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
export function seqWindowSlices(s0: number, s1: number, taus: Tau[]): SeqWindowSlice[] {
  if (s1 <= s0) return [];
  const segs = resolve(taus);
  if (segs.length === 0) return [{ outStart: 0, srcStart: s0, srcEnd: s1 }]; // identity
  // clip re-bases outStart to (a - s0) and scales source by speed — same as the old
  // inline fold; drop refId/speed to match the SeqWindowSlice shape.
  return clip(segs, s0, s1).map(s => ({ outStart: s.outStart, srcStart: s.srcStart, srcEnd: s.srcEnd }));
}

/** A word after remapToSequenceTime: the same word, its times now on the sequence clock. */
export type Sequenced<T> = Omit<T, "startTime" | "endTime"> & { startTime: SeqT; endTime: SeqT };

export function remapToSequenceTime<T extends { startTime: number; endTime: number }>(words: T[], taus: Tau[]): Sequenced<T>[] {
  return remapWordsThroughScene(words, taus) as unknown as Sequenced<T>[];
}

function remapWordsThroughScene<T extends { startTime: number; endTime: number }>(
  words: T[],
  taus: Tau[],
): T[] {
  if (words.length === 0) return words;

  const segs = resolve(taus);
  const EPS = 0.001;

  // Identity: every clip plays at its own source time, at speed 1 — a co-timed track whose audio
  // was never moved (or was split, or cut with length-matching spacers). Return the words untouched.
  //
  // A track's clips play back to back from 0, so a first clip taken from partway into the
  // recording plays at 0, not at its source time — as the app's roll-up places it. (This used to
  // be called identity too — "a lone offset>0 tau is still identity" — which only our synthetic
  // fixtures relied on: every real track starts at source 0.) Any spacer that doesn't match the
  // source gap, pure cut, reorder or speed change breaks identity the same way (the guest-displacement
  // bug was a pure cut left at source time).
  if (segs.every(s => s.speed === 1 && Math.abs(s.outStart - s.srcStart) <= EPS)) {
    return words;
  }
  return words.map(w => {
    // Match word to the seg whose source range contains it.
    // Prefer exact start match (word at boundary belongs to the tau starting there,
    // not the one ending there).
    const s = segs.find(s => w.startTime >= s.srcStart - EPS && w.startTime < s.srcEnd - EPS)
      || segs.find(s => Math.abs(w.startTime - s.srcStart) < EPS);
    if (!s) {
      // A clip whose head trims into the word (it starts a few ms after the word does) still
      // plays it — formattedWordsForTrack keeps any word a clip overlaps. Place it at the
      // clip's start, as the app does; left at source time it lands wherever the track's shift
      // puts it (observed: "frustrating" 10 s early, inside a spacer).
      const h = segs.find(s => w.startTime < s.srcStart && w.endTime > s.srcStart + EPS);
      if (!h) return w;
      return { ...w, startTime: h.outStart, endTime: h.outStart + (w.endTime - h.srcStart) / h.speed };
    }

    const shift = s.outStart - s.srcStart;
    if (shift === 0 && s.speed === 1) return w;

    return {
      ...w,
      startTime: s.outStart + (w.startTime - s.srcStart) / s.speed,
      endTime: s.outStart + (w.endTime - s.srcStart) / s.speed,
    };
  });
}

/**
 * Compute FormattedWord[] for a sequence by merging per-track formattedWords.
 *
 * Each track's formattedWords are in source time. This function:
 *
 * 1. Remaps per-track times from source → sequence using the track's taus
 * 2. Merges all tracks via mergeFormattedWords (interleave by time, speaker breaks)
 *
 * The taus define the source→sequence mapping: each tau's cumulative position
 * in the track timeline determines where its source audio sits in the sequence.
 *
 * For co-timed simultaneous recordings (all tracks recorded at the same time),
 * source time already IS sequence time. remapToSequenceTime detects this
 * automatically when every audio tau has position === offset and speed === 1.
 */
/**
 * Compute FormattedWord[] for a sequence by merging per-track formattedWords.
 *
 * Each track's formattedWords are in source time. This function:
 *   1. Remaps per-track times from source → sequence time using track taus
 *   2. Annotates each word with audio energy from stored RMS data (when available)
 *   3. Merges all tracks via mergeFormattedWords (sort, dedup, speaker breaks)
 *
 * Energy annotation enables the overlap dedup in mergeFormattedWords.
 * Each word gets three fields:
 *   - energy:           mean RMS of this word's own track in [startTime, endTime]
 *   - otherTrackEnergy: max mean RMS of all other tracks in the same range
 *   - trackIndex:       position in the tracks array (tie-break for equal energy)
 *
 * When energies are absent (no AudioEnergies on mediaRef), words are merged
 * without dedup. The energies come from mediaRef.audio.energies — Descript
 * stores Uint16 RMS chunks at 10hz on each track's mediaRef.
 */
export function formattedWordsForSequence(
  tracks: { formattedWords: TrackWord[]; taus: Tau[]; energies?: AudioEnergies; alignment?: RawWord[] }[],
): SeqWord[] {
  if (tracks.length === 0) return [];
  if (useAppRollup() && tracks.every((t) => t.alignment)) {
    return sequenceRollup(tracks.map((t) => ({ taus: t.taus, alignment: t.alignment!, energies: t.energies })));
  }

  const decodedRms = tracks.map(t => t.energies ? decodeRms(t.energies) : null);

  // The stored RMS arrays index each track's RAW source clock, but after
  // remapToSequenceTime the word times are SEQUENCE times — the two coincide
  // only for identity scenes. Map every energy read back through the owning
  // track's scene (audio taus, gain > 0); a sequence instant a track doesn't
  // play reads as zero energy.
  const sceneSegs = tracks.map(t => {
    const segs: Seg[] = [];
    for (const slot of resolveAll(t.taus)) {
      if (slot.kind === "audio" && (slot.tau.audioSegment?.gain ?? 1) > 0) segs.push(slot.seg);
    }
    return segs;
  });
  const energyAtSeq = (trackIdx: number, seqT0: number, seqT1: number): number => {
    const rms = decodedRms[trackIdx];
    if (!rms) return 0;
    const s0 = toSource(sceneSegs[trackIdx], seqT0);
    const s1 = toSource(sceneSegs[trackIdx], seqT1);
    if (!s0 || !s1) return 0;
    return meanEnergy(rms, s0.t, s1.t);
  };

  const remapped = tracks.map((t, trackIdx) => {
    const words = remapToSequenceTime(t.formattedWords, t.taus);
    if (!decodedRms[trackIdx]) return words;

    const otherIdx = tracks.map((_, i) => i).filter(i => i !== trackIdx && decodedRms[i]);

    return words.map(w => {
      const ownEnergy = energyAtSeq(trackIdx, w.startTime, w.endTime);
      const otherEnergy = Math.max(0, ...otherIdx.map(i => energyAtSeq(i, w.startTime, w.endTime)));
      return { ...w, energy: ownEnergy, otherTrackEnergy: otherEnergy, trackIndex: trackIdx };
    });
  });

  return asSeqWords(mergeFormattedWords(...remapped)); // the roll-up: track words → sequence words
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
    const buf = Buffer.from(chunk.rmsValuesEncoded, "base64");
    const u16 = new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
    for (let i = 0; i < u16.length && i < chunk.length; i++) {
      rms[chunk.offset + i] = u16[i];
    }
  }
  return { rms, hz };
}

/**
 * Compute mean RMS energy over a time range.
 *
 * Matches Descript's Wx function (module 91744):
 *   start = Math.round(startTime * hz)
 *   end   = max(Math.round(endTime * hz), start + 1)
 *   return sum(rms[start..end]) / (end - start)
 */
function meanEnergy(decoded: DecodedRms, startTime: number, endTime: number): number {
  const { rms, hz } = decoded;
  const s = Math.round(startTime * hz);
  const e = Math.max(Math.round(endTime * hz), s + 1);
  const clampedS = Math.max(0, s);
  const clampedE = Math.min(rms.length, e);
  if (clampedE <= clampedS) return 0;
  let sum = 0;
  for (let i = clampedS; i < clampedE; i++) sum += rms[i];
  return sum / (clampedE - clampedS);
}

// ─── The roll-up ─────────────────────────────────────────────────────────────
//
// Every sequence roll-up is sequenceRollup: the port of the Descript app's merge
// (lib/text/app-rollup.ts) on our inputs, energy at its true time (rule 2, docs/app-rollup.md).
// `DESCRIPT_ROLLUP=ours` falls back to mergeFormattedWords' energy dedup (formattedWordsForSequence).

let rollupOverride: "app" | "ours" | "keep" | undefined;

/** Force the roll-up for this process (tests, the compare script); undefined = follow the env. */
export function setRollup(mode: "app" | "ours" | "keep" | undefined): void {
  rollupOverride = mode;
}

const rollupMode = (): "app" | "ours" | "keep" => {
  const e = env("DESCRIPT_ROLLUP");
  return rollupOverride ?? (e === "ours" || e === "keep" ? e : "app");
};
/** True for the app's merge and for `keep`, its variant that never lets a placeholder swallow a
 *  real word (an experiment: `DESCRIPT_ROLLUP=keep`). */
export function useAppRollup(): boolean {
  return rollupMode() !== "ours";
}

/** Descript's energy rate for sequence roll-ups (module 119104 `gV`). */
export const ROLLUP_HZ = 10;
/** Gap filler the app lays between a clip's words (module 157283 `te`). */
const PLACEHOLDER_STEP = 0.25;

/**
 * The roll-up rule our text is written under. 1: the app's own (energy truncated clip by clip,
 * word times as summed). 2: ours — energy at its true sequence time, word clock to the
 * microsecond, the Filler flag honoured (docs/app-rollup.md "Our rule"). A project's text says
 * which rule wrote it through the commit note of the full rebuild that adopted it
 * (`descript edit adopt-rollup`, lib/episode/rollup-version.ts).
 */
export const ROLLUP_VERSION = 2;

/**
 * How the merge's energy is laid along a track (rollupInputs):
 *   "true-time"       ours: each clip's samples at the clip's true place on the word clock.
 *   "app-truncating"  the app's: each clip gets trunc(duration·hz) samples, copied end to end, so
 *                     every clip whose length is not a whole number of tenths pulls all later
 *                     energy on its track early. Kept ONLY for tests that pin the app-written
 *                     fixtures (test/app-breaks.test.ts); test/rollup-layout-guard.test.ts fails
 *                     if anything under lib/, cli/ or client/ asks for it.
 */
export type EnergyLayout = "true-time" | "app-truncating";

export type SeqRollWord = RollWord & { fw?: FormattedWord };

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
  const picks = appRollup(rollupInputs(tracks, layout), { hz: ROLLUP_HZ, keepSoloWords: rollupMode() === "keep" });
  if (clipsOut) for (const { word } of picks) clipsOut.push(word.clip ?? "");
  const out: FormattedWord[] = picks.map(({ word }) => ({ ...word.fw!, startTime: word.startTime, endTime: word.endTime }));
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
export function trackClipWords(tau: Tau, trackWords: TrackWord[]): TrackWord[] | undefined {
  const paired = formattedWordsForTau(tau, trackWords);
  return paired && asTrackWords(paired);
}

/** A track clip's words, or — when its text does not pair — the track's words for its span.
 *  Callers check the clip has an audio segment. */
export function trackClipWordsOrSlice(tau: Tau, trackWords: TrackWord[]): TrackWord[] {
  const a = tau.audioSegment!;
  return trackClipWords(tau, trackWords) ?? sliceFormattedWords(trackWords, a.offset, a.duration);
}

/** A roll-up's input, per track: its clips, its recording's words and the recording's energy. */
export type RollupTrack = { taus: Tau[]; alignment: RawWord[]; energies?: AudioEnergies };

/** A sequence's tracks as the roll-up reads them. */
export const rollupTracksOf = (seq: ResolvedSequence): RollupTrack[] =>
  seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies }));

/** A sequence rolled up from its tracks' clips and recordings, the way a rebuild does it:
 *  sequenceRollup, or under `DESCRIPT_ROLLUP=ours` each track paired (formattedWordsForTrack)
 *  and merged by formattedWordsForSequence. */
export function rollUpTracks(tracks: RollupTrack[]): SeqWord[] {
  // the same test formattedWordsForSequence makes, without pairing every track for nothing
  if (tracks.length > 0 && useAppRollup() && tracks.every((t) => t.alignment)) return sequenceRollup(tracks);
  return formattedWordsForSequence(tracks.map((t) => ({
    formattedWords: formattedWordsForTrack(t.taus, t.alignment),
    taus: t.taus,
    energies: t.energies,
    alignment: t.alignment,
  })));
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
): { alignment: SeqRollWord[]; energies?: Uint16Array }[] {
  const ours = layout === "true-time";
  const t6 = ours ? toMicros : (x: number) => x;
  return tracks.map((t, ti) => {
    const resolved = resolvedAlignmentForTrack(t.taus, t.alignment);
    const wordsIn = activeWordsIndex(resolved);
    const rms = t.energies ? decodeRms(t.energies) : null;
    const lens = t.taus.map((tau) => Math.trunc((tau.audioSegment?.duration ?? 0) * ROLLUP_HZ));
    let total = lens.reduce((a, b) => a + b, 0);
    if (ours) {
      const mEnd = t.taus.reduce((a, tau) => a + (tau.isBlocked ? 0 : tau.audioSegment?.duration ?? 0), 0);
      total = Math.max(total, Math.ceil(mEnd * ROLLUP_HZ - EDGE_EPS));
    }
    const energies = rms && rms.hz === ROLLUP_HZ ? new Uint16Array(total) : undefined;
    const words: SeqRollWord[] = [];
    let m = 0, v = 0;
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
        const raw = wordsIn(seg.offset, seg.offset + dur);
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
          for (let e: number = at; e + PLACEHOLDER_STEP < fw.startTime; e += PLACEHOLDER_STEP) words.push(ph(e));
          const isFiller = ours && filler.has(`${fw.startTime}|${fw.endTime}`);
          words.push(toSeq({ word: fw.bare, startTime: fw.startTime, endTime: fw.endTime, fw, clip, pos, sep: fw.trailing, ...(isFiller ? { filler: true } : {}) }));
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
