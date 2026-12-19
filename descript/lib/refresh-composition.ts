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
import type { RefWords } from "./text-layer.js";

// ─── Resolved Alignment ────────────────────────────────────────────────────

/**
 * Compute resolved alignment for a track (sequence scene).
 * Returns only alignment words that are fully covered by an audio tau.
 * Words in gaps (spacer taus, excised regions) are excluded.
 */
// 50% occupancy threshold — matches Descript's d3 slice (chunk-5007/80399.js:333)
// which is what lJ uses to check tau text against the raw alignment slice.
// A word is "active" if at least half its duration falls inside an active
// audio tau's range. Strict containment under-counts boundary words and
// produced drift when continuer/silence splits cut through words.
const ALIGN_OCCUPANCY = 0.5;

export function resolvedAlignmentForTrack(
  taus: Tau[],
  alignment: AlignmentWord[],
): AlignmentWord[] {
  // Collect covered ranges from active audio taus (exclude blocked/script clips)
  const audioTaus = taus
    .filter(t => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip)
    .sort((a, b) => a.audioSegment!.offset - b.audioSegment!.offset);

  if (audioTaus.length === 0) return [];

  return alignment.filter(w => {
    const wDur = w.endTime - w.startTime;
    if (wDur <= 0) return false;
    return audioTaus.some(t => {
      const offset = t.audioSegment!.offset;
      const end = offset + t.audioSegment!.duration;
      const overlap = Math.min(w.endTime, end) - Math.max(w.startTime, offset);
      return overlap >= wDur * ALIGN_OCCUPANCY;
    });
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
 * Get alignment words within a time range, mirroring Descript's d3 slice
 * (50% occupancy threshold). Boundary words are kept when at least half
 * their duration falls inside [start, end]. Asymmetric `<` vs `<=` ensures
 * a word straddling adjacent slices appears in exactly one.
 */
export function activeWordsInRange(
  resolvedAlignment: AlignmentWord[],
  start: number,
  end: number,
): AlignmentWord[] {
  if (resolvedAlignment.length === 0) return [];

  let p = -1;
  for (let i = 0; i < resolvedAlignment.length; i++) {
    if (resolvedAlignment[i].endTime > start) { p = i; break; }
  }
  if (p < 0) return [];

  let f = -1;
  for (let i = resolvedAlignment.length - 1; i >= p; i--) {
    if (resolvedAlignment[i].startTime < end) { f = i; break; }
  }
  if (f < 0) return [];

  if (p !== f) {
    const first = resolvedAlignment[p];
    const r0 = (first.endTime - first.startTime) * ALIGN_OCCUPANCY;
    if (first.startTime < start && first.endTime - start < r0) p += 1;
    const last = resolvedAlignment[f];
    const r1 = (last.endTime - last.startTime) * ALIGN_OCCUPANCY;
    if (last.endTime > end && end - last.startTime <= r1) f -= 1;
  } else {
    const w = resolvedAlignment[p];
    const r = (w.endTime - w.startTime) * ALIGN_OCCUPANCY;
    const inside = Math.min(w.endTime, end) - Math.max(w.startTime, start);
    if (inside < r) return [];
  }

  if (p > f) return [];
  return resolvedAlignment.slice(p, f + 1);
}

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
  const resolved = activeWordsInRange(resolvedAlignment, offset, offset + duration);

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
