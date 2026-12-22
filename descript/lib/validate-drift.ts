/**
 * validate-drift.ts — Drift detection using ResolvedProject.
 *
 * Replaces the inline drift detection in validateDocumentDeep (transport/)
 * which computes active words from raw alignment. This version uses:
 * - Track alignment (already on ResolvedTrack) for sequence drift
 * - Sequence formattedWords (pre-computed active words) for composition drift
 *
 * Lives in lib/ (not transport/) so it can import from lib/text/.
 */

import { normalizeWord, renderFormattedWords } from "./text/formatted-word.js";
import { sliceFormattedWords } from "./text/resolve-formatted-words.js";
import { isActiveAudioTau } from "./coordinate-clock.js";
import { wordSliceIndex } from "./word-slice.js";
import type { ResolvedProject } from "./types.js";

/**
 * Check that each sequence/composition tau's text matches alignment.
 * Returns drift error strings (same format as validateDocumentDeep).
 */
export function validateDrift(project: ResolvedProject): string[] {
  const errors: string[] = [];

  // --- Sequence (track-level) drift ---
  // Compare tau text against the raw alignment words its [offset, offset+duration] holds, by
  // the rule every clip's text is carved by (lib/word-slice.ts): a cut that lands mid-word
  // leaves the word to the clip with at least half of it, and an exact half to the later one.
  for (const track of project.tracks) {
    const wordsIn = wordSliceIndex(track.alignment);
    const taus = track.scene.timeline?.superTau?.taus || [];
    for (const tau of taus) {
      if (!isActiveAudioTau(tau)) continue;

      const { offset, duration } = tau.audioSegment;
      const alignWords = wordsIn(offset, offset + duration).map((w) => normalizeWord(w.word)).filter(Boolean);

      const tauWords = extractNormalized(tau.text?.string || "");

      if (alignWords.length === 0 && tauWords.length === 0) continue;

      if (tauWords.length !== alignWords.length ||
          tauWords.some((w, i) => w !== alignWords[i])) {
        const sceneName = track.scene.name || track.scene.id?.substring(0, 8);
        const tauLabel = tau.id?.substring(0, 8);
        errors.push(formatDriftError(sceneName, tauLabel, tauWords, alignWords));
      }
    }
  }

  // --- Track → Sequence consistency ---
  // Skipped: overlap dedup intentionally removes some track words from the
  // sequence formattedWords (words from the quieter speaker during overlap).
  // The text/alignment drift check above catches real mismatches.

  // --- Composition drift ---
  // Use sequence formattedWords (which represent active alignment words in
  // sequence time coordinates). Slice to the composition tau's time range.
  for (const comp of project.compositions) {
    // Find sequence formattedWords for this composition's mediaRefs
    for (const tau of comp.taus) {
      if (!isActiveAudioTau(tau)) continue;

      // Look up formattedWords by the tau's mediaRefId (combined→seq time, per-track→source time)
      const seqWords = project.sequenceWordsById.get(tau.audioSegment.mediaRefId);
      if (!seqWords) continue;

      const { offset, duration } = tau.audioSegment;
      const sliced = sliceFormattedWords(seqWords, offset, duration);
      // Use the same render path apply-edits uses to derive tau.text.string
      // so they agree by construction at composition-build time. Drift after
      // track edits still gets caught — formattedWords change → re-rendered
      // expected differs from stored tau.text.string.
      const expectedText = sliced.length > 0 ? renderFormattedWords(sliced) : "";
      const alignWords = extractNormalized(expectedText);

      const tauWords = extractNormalized(tau.text?.string || "");

      if (alignWords.length === 0 && tauWords.length === 0) continue;

      if (tauWords.length !== alignWords.length ||
          tauWords.some((w, i) => w !== alignWords[i])) {
        const sceneName = comp.composition.name || comp.composition.id?.substring(0, 8);
        const tauLabel = tau.id?.substring(0, 8);
        errors.push(formatDriftError(sceneName, tauLabel, tauWords, alignWords));
      }
    }
  }

  return errors;
}


/** Extract normalized words from text for drift comparison. */
function extractNormalized(text: string): string[] {
  const result: string[] = [];
  const tokenRe = /\S+/g;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    const norm = normalizeWord(match[0]);
    if (norm) result.push(norm);
  }
  return result;
}

/** Format a drift error message (matches validateDocumentDeep format). */
function formatDriftError(
  sceneName: string,
  tauLabel: string,
  tauWords: string[],
  alignWords: string[],
): string {
  const tauPreview = tauWords.slice(0, 5).join(" ");
  const alignPreview = alignWords.slice(0, 5).join(" ");
  return (
    `Scene "${sceneName}" tau ${tauLabel}: text/alignment drift — ` +
    `text[${tauWords.length}]: "${tauPreview}${tauWords.length > 5 ? "…" : ""}" vs ` +
    `align[${alignWords.length}]: "${alignPreview}${alignWords.length > 5 ? "…" : ""}"`
  );
}
