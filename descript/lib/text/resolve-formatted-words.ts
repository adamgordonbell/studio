/**
 * resolve-formatted-words.ts — Composition-level FormattedWord computation,
 * slicing, and re-pairing.
 */

import {
  type FormattedWord,
  pairTextWithAlignment,
} from "./formatted-word.js";

// ─── Composition-level ──────────────────────────────────────────────────────

interface Tau {
  id: string;
  text: { string: string; attributes: unknown[] };
  audioSegment?: {
    mediaRefId?: string;
    offset: number;
    duration: number;
  };
  isBlocked?: boolean;
  isScriptClip?: boolean;
}

/**
 * Slice FormattedWords to those that occupy ≥50% of their duration inside
 * [offset, offset+duration]. Mirrors Descript's `d3` slice (chunk-5007/80399.js:333,
 * occupancy threshold B9=0.5) which is what `lJ` consults when checking text
 * vs alignment. Boundary words are kept when more of them is inside than
 * outside; the asymmetric `<` vs `<=` thresholds ensure a word straddling
 * adjacent slices appears in exactly one of them.
 *
 * Was previously strict-containment (`startTime >= offset && endTime <= end`),
 * which caused boundary words to be dropped from text on both sides while
 * `lJ` kept them, producing layer-1/3 drift on continuer/silence splits.
 */
const SLICE_OCCUPANCY = 0.5;

export function sliceFormattedWords<W extends FormattedWord>(
  words: W[],
  offset: number,
  duration: number,
): W[] {
  if (words.length === 0) return [];
  const end = offset + duration;

  // p = first index where endTime > offset (overlaps the start)
  let p = -1;
  for (let i = 0; i < words.length; i++) {
    if (words[i].endTime > offset) { p = i; break; }
  }
  if (p < 0) return [];

  // f = last index where startTime < end (overlaps the end)
  let f = -1;
  for (let i = words.length - 1; i >= p; i--) {
    if (words[i].startTime < end) { f = i; break; }
  }
  if (f < 0) return [];

  if (p !== f) {
    const first = words[p];
    const r0 = (first.endTime - first.startTime) * SLICE_OCCUPANCY;
    if (first.startTime < offset && first.endTime - offset < r0) p += 1;
    const last = words[f];
    const r1 = (last.endTime - last.startTime) * SLICE_OCCUPANCY;
    if (last.endTime > end && end - last.startTime <= r1) f -= 1;
  } else {
    const w = words[p];
    const r = (w.endTime - w.startTime) * SLICE_OCCUPANCY;
    const inside = Math.min(w.endTime, end) - Math.max(w.startTime, offset);
    if (inside < r) return [];
  }

  if (p > f) return [];
  return words.slice(p, f + 1);
}

/**
 * `sliceFormattedWords` for many spans over ONE word list that does not change between the
 * calls (each clip of a composition or track slicing the same ref's words: the linear scans
 * made that clips × words). Built once in O(n), each query `(start, end)` — end being
 * `offset + duration` as the slice computes it — is two binary searches and returns exactly
 * what the slice (or refresh-composition's `activeWordsInRange`, the same rule) returns:
 *  - p, the first word with endTime > start, is the first index whose running MAX of endTime
 *    exceeds start (where that max first exceeds start it is that word's own endTime);
 *  - f, the last word from p on with startTime < end, is the last index whose running MIN of
 *    startTime from the right is below end (symmetrically), or none when that index is < p.
 * Both running extremes are monotone, so they binary-search. A NaN time anywhere makes the
 * extremes meaningless, so such a list keeps the plain scan.
 */
export function wordSliceIndex<W extends { startTime: number; endTime: number }>(words: W[]): (start: number, end: number) => W[] {
  const n = words.length;
  const maxEnd = new Float64Array(n);
  const minStart = new Float64Array(n);
  let nan = false;
  for (let i = 0; i < n; i++) {
    const e = words[i].endTime;
    if (Number.isNaN(e) || Number.isNaN(words[i].startTime)) nan = true;
    maxEnd[i] = i === 0 ? e : Math.max(maxEnd[i - 1], e);
  }
  for (let i = n - 1; i >= 0; i--) {
    const s = words[i].startTime;
    minStart[i] = i === n - 1 ? s : Math.min(minStart[i + 1], s);
  }
  if (nan) return (start, end) => sliceByScan(words, start, end);
  return (start, end) => {
    if (n === 0) return [];
    let lo = 0, hi = n; // p: first i with maxEnd[i] > start
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (maxEnd[mid] > start) hi = mid;
      else lo = mid + 1;
    }
    if (lo === n) return [];
    const p = lo;
    lo = 0; hi = n; // f: last i with minStart[i] < end (minStart is non-decreasing)
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (minStart[mid] < end) lo = mid + 1;
      else hi = mid;
    }
    return occupancyTrim(words, p, lo - 1 >= p ? lo - 1 : -1, start, end);
  };
}

/** The two scans of the slice, then its boundary rule. */
function sliceByScan<W extends { startTime: number; endTime: number }>(words: W[], start: number, end: number): W[] {
  if (words.length === 0) return [];
  let p = -1;
  for (let i = 0; i < words.length; i++) {
    if (words[i].endTime > start) { p = i; break; }
  }
  if (p < 0) return [];
  let f = -1;
  for (let i = words.length - 1; i >= p; i--) {
    if (words[i].startTime < end) { f = i; break; }
  }
  return occupancyTrim(words, p, f, start, end);
}

/** The slice's boundary rule once p (first word ending after start) and f (last word from p on
 *  starting before end, -1 for none) are known: a boundary word stays when at least half of it
 *  is inside. */
function occupancyTrim<W extends { startTime: number; endTime: number }>(words: W[], p: number, f: number, start: number, end: number): W[] {
  if (f < 0) return [];
  if (p !== f) {
    const first = words[p];
    const r0 = (first.endTime - first.startTime) * SLICE_OCCUPANCY;
    if (first.startTime < start && first.endTime - start < r0) p += 1;
    const last = words[f];
    const r1 = (last.endTime - last.startTime) * SLICE_OCCUPANCY;
    if (last.endTime > end && end - last.startTime <= r1) f -= 1;
  } else {
    const w = words[p];
    const r = (w.endTime - w.startTime) * SLICE_OCCUPANCY;
    const inside = Math.min(w.endTime, end) - Math.max(w.startTime, start);
    if (inside < r) return [];
  }
  if (p > f) return [];
  return words.slice(p, f + 1);
}

/** Formatted words back to alignment words: the bare word, its times and speaker, the
 *  formatting dropped. The one conversion for every layer — a track's words written back as
 *  its recording's alignment (trackWordsToRaw), a sequence's as its combined alignment, any
 *  words re-paired against new text. */
export function wordsToAlignment(
  words: readonly FormattedWord[],
): { word: string; startTime: number; endTime: number; speaker?: { speakerId: string }; attrs?: number; tag?: string; extra?: unknown }[] {
  // The word's own flags (attrs, tag, extra) follow the speaker, the order the app writes them:
  // a word restored by an undo must come back with the filler mark it had.
  return words.map((w) => ({
    word: w.bare,
    startTime: w.startTime,
    endTime: w.endTime,
    ...(w.speaker ? { speaker: w.speaker } : {}),
    ...(w.flags ?? {}),
  }));
}

/**
 * Compute FormattedWord[] for a single tau by slicing sequence-level words
 * and re-pairing with the tau's own text formatting.
 *
 * Returns undefined if the tau is a spacer, blocked, or has no matching words.
 *
 * IMPORTANT — re-pair semantics: this preserves the *tau's existing text*
 * shape. When `tau.text.string` has fewer (or different) words than the
 * sliced alignment, `pairTextWithAlignment` returns only as many FormattedWords
 * as the text covers. So this function does NOT recover words that exist in
 * the alignment but are missing from the comp tau text — it would silently
 * keep the stale word count.
 *
 * If you're rebuilding tau text after the alignment grew (e.g. recovering
 * cross-talk words), do NOT use this. Use `sliceFormattedWords` directly and
 * render via `renderFormattedWords` so the new text matches the new alignment
 * word-for-word. See validity-and-drift.md for the invariant this avoids.
 */
export function formattedWordsForTau(
  tau: Tau,
  sequenceWords: FormattedWord[],
): FormattedWord[] | undefined {
  if (!tau.audioSegment?.mediaRefId) return undefined;
  if (tau.isScriptClip) return undefined;
  if (tau.isBlocked) return undefined;

  const { offset, duration } = tau.audioSegment;
  return pairSlice(tau, sliceFormattedWords(sequenceWords, offset, duration));
}

/** `formattedWordsForTau` once the clip's slice of the words is in hand (a caller slicing many
 *  clips through one wordSliceIndex). */
export function pairSlice(tau: Tau, sliced: FormattedWord[]): FormattedWord[] | undefined {
  if (sliced.length === 0) return undefined;

  try {
    return pairTextWithAlignment(tau.text.string, wordsToAlignment(sliced));
  } catch {
    return undefined;
  }
}
