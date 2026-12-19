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
  const sliced = sliceFormattedWords(sequenceWords, offset, duration);
  if (sliced.length === 0) return undefined;

  try {
    return pairTextWithAlignment(tau.text.string, wordsToAlignment(sliced));
  } catch {
    return undefined;
  }
}
