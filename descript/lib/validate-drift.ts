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
import type { AlignmentWord, ResolvedProject } from "./types.js";

/**
 * Check that each sequence/composition tau's text matches alignment.
 * Returns drift error strings (same format as validateDocumentDeep).
 */
export function validateDrift(project: ResolvedProject): string[] {
  const errors: string[] = [];

  // --- Sequence (track-level) drift ---
  // Compare tau text against raw alignment words in [offset, offset+duration].
  for (const track of project.tracks) {
    const taus = track.scene.timeline?.superTau?.taus || [];
    for (const tau of taus) {
      if (tau.isScriptClip) continue;
      if (tau.isBlocked) continue;
      if (!tau.audioSegment?.mediaRefId) continue;

      const { offset, duration } = tau.audioSegment;
      const alignWords = sliceAlignmentWords(track.alignment, offset, duration);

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
      if (tau.isScriptClip) continue;
      if (tau.isBlocked) continue;
      if (!tau.audioSegment?.mediaRefId) continue;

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


/**
 * Slice raw alignment words to a tau's [offset, offset+duration], normalize, return bare words.
 *
 * A word belongs to the tau whose time range its audio MOSTLY overlaps (majority of the word's
 * duration), not strict containment. Tau cuts can land mid-word — a word whose tail (or head)
 * spills a fraction past the boundary still belongs to the tau it's mostly inside. Strict
 * `startTime>=offset && endTime<=end` mis-drops those, flagging false drift on hand-edited
 * projects (e.g. one episode's crosstalk fix left cuts mid-word). Contiguous taus + strict-majority
 * assign each word to exactly one tau, so no double-count.
 */
function sliceAlignmentWords(alignment: AlignmentWord[], offset: number, duration: number): string[] {
  const end = offset + duration;
  const result: string[] = [];

  // Binary search for the first word starting at/after offset...
  let lo = 0;
  let hi = alignment.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (alignment[mid].startTime < offset) lo = mid + 1;
    else hi = mid;
  }
  // ...then back up to catch a word that starts before offset but extends into the segment.
  while (lo > 0 && alignment[lo - 1].endTime > offset) lo--;

  for (let i = lo; i < alignment.length; i++) {
    const aw = alignment[i];
    if (aw.startTime >= end) break;
    const dur = aw.endTime - aw.startTime;
    const overlap = Math.min(aw.endTime, end) - Math.max(aw.startTime, offset);
    // Majority overlap; zero-duration words fall back to start-time containment.
    const belongs = dur <= 0 ? aw.startTime >= offset && aw.startTime < end : overlap * 2 > dur;
    if (belongs) {
      const norm = normalizeWord(aw.word);
      if (norm) result.push(norm);
    }
  }

  return result;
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
