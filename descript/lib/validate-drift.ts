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
import { playsNoWords, scenesBelowCompositions, textIsChecked } from "./checked-clips.js";
import { wordSliceIndex } from "./word-slice.js";
import type { AlignmentWord, MediaRef, ResolvedProject, Tau } from "./types.js";

/**
 * Check that each clip's text matches its alignment, for the clips the app checks
 * (lib/checked-clips.ts). Returns drift error strings (same format as validateDocumentDeep).
 */
export function validateDrift(project: ResolvedProject): string[] {
  const errors: string[] = [];
  const check = (scene: { id?: string; name?: string }, tau: Tau, expected: string[]) => {
    const alignWords = playsNoWords(tau) ? [] : expected;
    const tauWords = extractNormalized(tau.text?.string || "");
    if (tauWords.length === alignWords.length && tauWords.every((w, i) => w === alignWords[i])) return;
    errors.push(formatDriftError(scene.name || scene.id?.substring(0, 8) || "?", tau.id?.substring(0, 8), tauWords, alignWords));
  };

  // The words a clip's [offset, offset+duration] holds in its media's own alignment, by the rule
  // every clip's text is carved by (lib/word-slice.ts): a cut that lands mid-word leaves the word
  // to the clip with at least half of it, and an exact half to the later one.
  const slices = new Map<string, ReturnType<typeof wordSliceIndex<AlignmentWord>>>();
  const rawWords = (ref: MediaRef, offset: number, duration: number): string[] => {
    let wordsIn = slices.get(ref.id);
    if (!wordsIn) slices.set(ref.id, (wordsIn = wordSliceIndex(ref.voiceover?.metadata?.alignment ?? [])));
    return wordsIn(offset, offset + duration).map((w) => normalizeWord(w.word)).filter(Boolean);
  };

  // --- Tracks, transcripts, pinned layers and restorable scenes: the media's own words ---
  // Track → sequence consistency is not checked: overlap dedup intentionally removes some track
  // words from the sequence's (words from the quieter speaker during overlap).
  for (const { scenes } of scenesBelowCompositions(project.doc)) {
    for (const scene of scenes) {
      for (const tau of scene.timeline?.superTau?.taus ?? []) {
        const ref = project.mediaRefById.get(tau.audioSegment?.mediaRefId ?? "");
        if (ref && textIsChecked(tau, ref)) check(scene, tau, rawWords(ref, tau.audioSegment.offset, tau.audioSegment.duration));
      }
    }
  }

  // --- Composition drift ---
  // Use sequence formattedWords (which represent active alignment words in
  // sequence time coordinates). Slice to the composition tau's time range.
  for (const comp of project.compositions) {
    for (const tau of comp.taus) {
      const ref = project.mediaRefById.get(tau.audioSegment?.mediaRefId ?? "");
      if (!ref || !textIsChecked(tau, ref)) continue;
      const { offset, duration, mediaRefId } = tau.audioSegment;

      // formattedWords by the tau's mediaRefId (combined→seq time, per-track→source time); media
      // that is neither a sequence's nor a track's has only its own words
      const seqWords = project.sequenceWordsById.get(mediaRefId);
      if (!seqWords) {
        check(comp.composition, tau, rawWords(ref, offset, duration));
        continue;
      }
      // Use the same render path apply-edits uses to derive tau.text.string
      // so they agree by construction at composition-build time. Drift after
      // track edits still gets caught — formattedWords change → re-rendered
      // expected differs from stored tau.text.string.
      const sliced = sliceFormattedWords(seqWords, offset, duration);
      check(comp.composition, tau, sliced.length > 0 ? extractNormalized(renderFormattedWords(sliced)) : []);
    }
  }

  return errors;
}


export interface NewDrift {
  /** drift on a clip that had none */
  fresh: string[];
  /** drift on a clip that had some already, whatever its words are now */
  carried: string[];
}

/** Sort `after` (validateDrift of an edited project) by whether the clip had drifted in `before`
 *  too. The clip is the key, not the message: a clip that did not match its words and still does
 *  not is the project's old problem, though an edit beside it changes the words the message quotes.
 *  The save gate holds `tau-text-drift` to the same (issueKey, lib/lint/index.ts). */
export function newDrift(before: string[], after: string[]): NewDrift {
  const clip = (d: string) => d.split(DRIFT_MARK)[0];
  const old = new Set(before.map(clip));
  return { fresh: after.filter((d) => !old.has(clip(d))), carried: after.filter((d) => old.has(clip(d))) };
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

/** Ends the part of a message that names the clip. */
const DRIFT_MARK = ": text/alignment drift — ";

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
    `Scene "${sceneName}" tau ${tauLabel}${DRIFT_MARK}` +
    `text[${tauWords.length}]: "${tauPreview}${tauWords.length > 5 ? "…" : ""}" vs ` +
    `align[${alignWords.length}]: "${alignPreview}${alignWords.length > 5 ? "…" : ""}"`
  );
}
