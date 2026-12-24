/**
 * resolve-formatted-words.ts — Composition-level FormattedWord computation,
 * slicing, and re-pairing.
 */

import {
  type FormattedWord,
  type WordTag,
  pairTextWithAlignment,
} from "./formatted-word.js";
import { wordsInSpan, type TimeOf } from "../word-slice.js";
import { isActiveAudioTau } from "../coordinate-clock.js";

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
 * The formatted words a clip `[offset, offset + duration]` holds: `wordsInSpan` (the one
 * home of the 50% rule, lib/word-slice.ts) in the offset/duration shape a clip's audio
 * segment has.
 */
export function sliceFormattedWords<W extends FormattedWord>(
  words: W[],
  offset: TimeOf<W>,
  duration: number,
): W[] {
  return wordsInSpan(words, offset, (offset + duration) as TimeOf<W>);
}

/** Formatted words back to alignment words: the bare word, its times and speaker, the
 *  formatting dropped. The one conversion for every layer — a track's words written back as
 *  its recording's alignment (trackWordsToRaw), a sequence's as its combined alignment, any
 *  words re-paired against new text. */
export function wordsToAlignment<C extends number>(
  words: readonly FormattedWord<C>[],
): { word: string; startTime: C; endTime: C; speaker?: { speakerId: string }; attrs?: number; tag?: WordTag; extra?: unknown }[] {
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
 * Returns undefined if the tau is not an active audio tau, or has no matching words.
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
  if (!isActiveAudioTau(tau)) return undefined;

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
