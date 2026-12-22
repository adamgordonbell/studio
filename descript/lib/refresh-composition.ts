/**
 * refresh-composition.ts — Resolved alignment and composition text refresh.
 *
 * "Resolved alignment" = the alignment words that are actually active at a
 * given level. At the track level, it's raw alignment filtered to words covered
 * by audio taus. At the sequence level, it's the merge of all tracks' resolved
 * alignments. Compositions use the sequence's resolved alignment to refresh
 * their tau text.
 *
 * This replaces the "blocked ranges" approach — instead of computing negative
 * exclusion zones, we compute the positive set of active words.
 */

import type { AlignmentWord, FormattedWord, Tau, Composition } from "./types.js";
import { normalizeWord, renderFormattedWords } from "./text/formatted-word.js";
import { compClipWords } from "./comp-words.js";
import { WORD_OCCUPANCY, wordsInSpan } from "./word-slice.js";
import type { RefWords } from "./text-layer.js";

// ─── Resolved Alignment ────────────────────────────────────────────────────

/**
 * Compute resolved alignment for a track (sequence scene).
 * Returns only alignment words that are fully covered by an audio tau.
 * Words in gaps (spacer taus, excised regions) are excluded.
 */
// A word is "active" if at least half its duration (WORD_OCCUPANCY, lib/word-slice.ts) falls
// inside an active audio tau's range. This asks whether ANY clip covers the word, so an exact
// half counts on either side (`>=`), where a span's own slice gives it to the later span.
export function resolvedAlignmentForTrack(
  taus: Tau[],
  alignment: AlignmentWord[],
): AlignmentWord[] {
  // Collect covered ranges from active audio taus (exclude blocked/script clips)
  const audioTaus = taus
    .filter(t => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip)
    .sort((a, b) => a.audioSegment!.offset - b.audioSegment!.offset);

  if (audioTaus.length === 0) return [];

  const covered = (w: AlignmentWord, t: Tau): boolean => {
    const offset = t.audioSegment!.offset;
    const end = offset + t.audioSegment!.duration;
    const overlap = Math.min(w.endTime, end) - Math.max(w.startTime, offset);
    return overlap >= (w.endTime - w.startTime) * WORD_OCCUPANCY;
  };
  const coveredByAny = (w: AlignmentWord): boolean => audioTaus.some(t => covered(w, t));

  // Indexed form of `coveredByAny` (it was words × clips: ~10M overlap tests per resolve of a
  // long silenced track). A clip that starts at or after the word ends, or ends at or before
  // it starts, overlaps it by <= 0, which can never reach a POSITIVE threshold — so only
  // clips with offset < word end (a prefix of the offset-sorted list, by binary search) whose
  // end > word start are tested, walking back until no earlier clip can reach the word
  // (prefix max of clip ends). Same clips tested by the same expression; any non-finite
  // time, or a threshold that underflows to 0, takes the plain scan.
  const n = audioTaus.length;
  const offs = new Float64Array(n);
  const maxEnd = new Float64Array(n);
  let finite = true;
  for (let i = 0; i < n; i++) {
    const a = audioTaus[i].audioSegment!;
    offs[i] = a.offset;
    const end = a.offset + a.duration;
    if (!Number.isFinite(a.offset) || !Number.isFinite(end)) finite = false;
    maxEnd[i] = i === 0 ? end : Math.max(maxEnd[i - 1], end);
  }
  return alignment.filter(w => {
    const wDur = w.endTime - w.startTime;
    if (wDur <= 0) return false;
    if (!finite || !(wDur * WORD_OCCUPANCY > 0) || !Number.isFinite(w.startTime) || !Number.isFinite(w.endTime)) return coveredByAny(w);
    let lo = 0, hi = n; // first clip with offset >= w.endTime
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offs[mid] < w.endTime) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo - 1; j >= 0 && maxEnd[j] > w.startTime; j--) {
      if (covered(w, audioTaus[j])) return true;
    }
    return false;
  });
}

/**
 * Compute resolved alignment for a sequence (multiple tracks merged).
 * Takes per-track data and the combined alignment. Returns combined alignment
 * words that are covered by at least one track's audio taus.
 */
export function resolvedAlignmentForSequence(
  tracks: { taus: Tau[]; alignment: AlignmentWord[] }[],
  combinedAlignment: AlignmentWord[],
): AlignmentWord[] {
  // Build a set of active word time ranges from all tracks
  const activeRanges = new Set<string>();
  for (const track of tracks) {
    const resolved = resolvedAlignmentForTrack(track.taus, track.alignment);
    for (const w of resolved) {
      activeRanges.add(`${w.startTime}:${w.endTime}`);
    }
  }

  if (activeRanges.size === 0) return [];

  // Filter combined alignment to only active words
  return combinedAlignment.filter(w =>
    activeRanges.has(`${w.startTime}:${w.endTime}`),
  );
}

// ─── Tau Text Refresh ───────────────────────────────────────────────────────

/**
 * Subtract a tau's text down to the words still present in the resolved
 * alignment.
 *
 * SUBTRACTIVE ONLY — designed for the case where the new resolved alignment
 * is a subset of the old (mute, silence, retake removal). The preferred path
 * filters the existing comp `formattedWords` by the active set, and the
 * fallback walks original tau text tokens keeping ones that match. Neither
 * path adds new words. If the new alignment has words the comp tau text
 * never had (e.g. recovered cross-talk after fixing a alignment-word-overlong
 * suppression), this function will leave them out and trip lJ drift.
 *
 * For additive refreshes, render directly from the new sliced sequence words
 * via `renderFormattedWords(sliceFormattedWords(merged, offset, duration))` —
 * see `writeSequenceAlignment` in lib/store/sequence-alignment.ts for a worked
 * example, and validity-and-drift.md for the invariant.
 *
 * Preferred path (formattedWords available): set intersection — filters to
 * words still in the resolved alignment (by time range), then re-renders.
 * Preserves composition-level formatting.
 *
 * Fallback (formattedWords empty — e.g., re-pairing failed due to drift after
 * track edits): derives text directly from resolved alignment words. Loses
 * composition formatting but produces correct text.
 *
 * Returns the tau unchanged if it has no audioSegment (spacer, script clip).
 */
export function subtractTauTextByAlignment(
  tau: Tau,
  resolvedAlignment: AlignmentWord[],
  compositionFormattedWords: FormattedWord[],
): Tau {
  if (!tau.audioSegment?.mediaRefId) return tau;
  if (tau.isScriptClip) return tau;
  if (tau.isBlocked) return tau;

  const { offset, duration } = tau.audioSegment;
  const resolved = wordsInSpan(resolvedAlignment, offset, offset + duration);

  if (resolved.length === 0) {
    return {
      ...tau,
      text: { ...tau.text, string: "\n" },
    };
  }

  // Preferred path: set intersection on pre-paired formattedWords
  if (compositionFormattedWords.length > 0) {
    const activeSet = new Set(resolved.map(w => `${w.startTime}:${w.endTime}`));
    const surviving = compositionFormattedWords.filter(w => activeSet.has(`${w.startTime}:${w.endTime}`));

    if (surviving.length > 0) {
      const originalEnding = tau.text.string.match(/(\s*)$/)?.[1] ?? "";
      const rendered = renderFormattedWords(surviving);
      const text = rendered.trimEnd() + (originalEnding || " ");
      return { ...tau, text: { ...tau.text, string: text } };
    }
  }

  // Fallback: walk tau text tokens against resolved alignment.
  // This fires when formattedWordsForTau returned undefined (re-pairing failed
  // due to drift after track edits — the composition tau text has words the
  // sequence no longer covers). Walk the original text, keeping tokens that
  // match the resolved alignment in order. Preserves composition formatting
  // for surviving words.
  const tokenRe = /(\S+)(\s*)/g;
  let alignCursor = 0;
  const kept: string[] = [];
  let m;

  while ((m = tokenRe.exec(tau.text.string)) !== null) {
    if (alignCursor >= resolved.length) break;

    const norm = normalizeWord(m[1]);
    if (!norm) {
      kept.push(m[1] + m[2]);
      continue;
    }

    if (norm === normalizeWord(resolved[alignCursor].word)) {
      kept.push(m[1] + m[2]);
      alignCursor++;
    }
    // else: word not in resolved alignment — skip it
  }

  const originalEnding = tau.text.string.match(/(\s*)$/)?.[1] ?? "";
  const text = kept.join("").trimEnd() + (originalEnding || " ");
  return { ...tau, text: { ...tau.text, string: text } };
}

/**
 * Refresh all composition tau text from resolved alignment.
 * Call this after any sequence edit to sync composition text.
 *
 * Builds per-tau formattedWords by slicing sequence words to each tau's
 * time range and re-pairing with the tau's text.
 */
export function refreshComposition(
  comp: Composition,
  resolvedAlignment: AlignmentWord[],
  sequenceWords: RefWords,
): Composition {
  const taus = comp.timeline.superTau.taus.map(tau => {
    const tauWords = compClipWords(tau, sequenceWords) ?? [];
    return subtractTauTextByAlignment(tau, resolvedAlignment, tauWords);
  });

  return {
    ...comp,
    timeline: {
      ...comp.timeline,
      superTau: { ...comp.timeline.superTau, taus },
    },
  };
}
