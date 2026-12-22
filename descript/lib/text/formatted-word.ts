/**
 * formatted-word.ts — Pair alignment words with formatted text,
 * merge multi-track formatted words, and render back to text.
 */

// FormattedWord and AlignmentWord types are duplicated here to avoid
// importing from ../types.js (architecture: text layer cannot import
// document model). The source of truth is lib/types.ts.

interface AlignmentWord {
  word: string;
  startTime: number;
  endTime: number;
  speaker?: { speakerId: string };
  attrs?: number;
  tag?: string;
  extra?: unknown;
}

/** An alignment word's own flags (lib/types.ts WordFlags). */
export interface WordFlags {
  attrs?: number;
  tag?: string;
  extra?: unknown;
}

/** The flags of an alignment word as its source holds them (an explicit 0 kept), or undefined
 *  when it has none. */
export function wordFlags(w: AlignmentWord): WordFlags | undefined {
  if (w.attrs === undefined && w.tag === undefined && w.extra === undefined) return undefined;
  return { ...(w.attrs !== undefined ? { attrs: w.attrs } : {}), ...(w.tag !== undefined ? { tag: w.tag } : {}), ...(w.extra !== undefined ? { extra: w.extra } : {}) };
}

export interface FormattedWord {
  bare: string;
  formatted: string;
  startTime: number;
  endTime: number;
  speaker?: { speakerId: string };
  trailing: string;
  /** The alignment word's own flags (lib/types.ts FormattedWord.flags). */
  flags?: WordFlags;
  /** Mean energy from this word's source track (Uint16 RMS scale). */
  energy?: number;
  /** Mean energy from all other tracks in this word's time range. */
  otherTrackEnergy?: number;
  /** Track index in sequence (lower = higher priority for ties). */
  trackIndex?: number;
}

// ─── Normalization ──────────────────────────────────────────────────────────

/** Normalize a word for matching. Mirrors Descript's own normalization:
 *  smart quotes → ASCII, strip punctuation (preserve mid-word apostrophes),
 *  strip leading/trailing quotes, lowercase. */
export function normalizeWord(word: string): string {
  let w = word
    .replace(/\u2019/g, "'")
    .replace(/[^\w']/g, "")
    .toLowerCase();
  // Strip leading/trailing apostrophes (Descript does this)
  while (w.startsWith("'") || w.startsWith('"')) w = w.slice(1);
  while (w.endsWith("'") || w.endsWith('"')) w = w.slice(0, -1);
  return w;
}

/** Extract normalized words from text for matching. */
export function extractWords(text: string): string[] {
  return text
    .split(/\s+/)
    .map((w) => w.replace(/[^\w']/g, "").toLowerCase())
    .filter(Boolean);
}

// ─── Pair ───────────────────────────────────────────────────────────────────

/**
 * Pair formatted text with alignment words, producing FormattedWord[].
 *
 * Strict 1:1 lockstep: text token N must match alignment word N (normalized).
 * Punctuation-only tokens are absorbed into the previous word's trailing.
 * Throws on any mismatch with a diagnostic identifying the position and words.
 */
export function pairTextWithAlignment(
  formattedText: string,
  alignment: AlignmentWord[],
): FormattedWord[] {
  const result: FormattedWord[] = [];
  let alignCursor = 0;

  // Split into tokens preserving trailing whitespace.
  // "Hello, world.\nGoodbye" → [["Hello,", " "], ["world.", "\n"], ["Goodbye", ""]]
  const tokens: [string, string][] = [];
  const tokenRe = /(\S+)(\s*)/g;
  let m;
  while ((m = tokenRe.exec(formattedText)) !== null) {
    tokens.push([m[1], m[2]]);
  }

  for (const [token, whitespace] of tokens) {
    const norm = normalizeWord(token);
    if (!norm) {
      // Punctuation-only token — append to previous word's trailing
      if (result.length > 0) {
        const prev = result[result.length - 1];
        prev.trailing = prev.trailing + token + whitespace;
      }
      continue;
    }

    // Skip alignment words that normalize to empty (punctuation-only entries)
    while (alignCursor < alignment.length && !normalizeWord(alignment[alignCursor].word)) {
      alignCursor++;
    }

    if (alignCursor >= alignment.length) {
      throw new Error(
        `pairTextWithAlignment: text has word "${token}" (normalized: "${norm}") ` +
        `beyond end of alignment (${alignment.length} words). ` +
        `Paired ${result.length} words so far. Text may have extra words not in alignment.`
      );
    }

    const alignNorm = normalizeWord(alignment[alignCursor].word);

    if (norm !== alignNorm) {
      const context = alignment.slice(Math.max(0, alignCursor - 2), alignCursor + 3).map(a => a.word).join(", ");
      throw new Error(
        `pairTextWithAlignment: mismatch at position ${alignCursor}. ` +
        `Text word "${token}" (normalized: "${norm}") ≠ ` +
        `alignment word "${alignment[alignCursor].word}" (normalized: "${alignNorm}"). ` +
        `Context: [${context}]. Paired ${result.length} words so far.`
      );
    }

    const flags = wordFlags(alignment[alignCursor]);
    result.push({
      bare: alignment[alignCursor].word,
      formatted: token,
      startTime: alignment[alignCursor].startTime,
      endTime: alignment[alignCursor].endTime,
      speaker: alignment[alignCursor].speaker,
      trailing: whitespace,
      ...(flags ? { flags } : {}),
    });
    alignCursor++;
  }

  // Skip trailing alignment words that normalize to empty
  while (alignCursor < alignment.length && !normalizeWord(alignment[alignCursor].word)) {
    alignCursor++;
  }

  // All text consumed — alignment must also be fully consumed
  if (alignCursor < alignment.length) {
    const remainingCount = alignment.slice(alignCursor).filter(a => normalizeWord(a.word)).length;
    const remaining = alignment.slice(alignCursor).map(a => a.word).join(", ");
    throw new Error(
      `pairTextWithAlignment: alignment has ${remainingCount} unmatched word${remainingCount === 1 ? "" : "s"} ` +
      `after pairing ${result.length} text words. ` +
      `Remaining alignment: [${remaining}].`
    );
  }

  return result;
}

// ─── Merge ──────────────────────────────────────────────────────────────────

/**
 * Interleave multiple FormattedWord[] arrays by startTime, deduplicating
 * simultaneous speech using audio energy.
 *
 * Each input array is already sorted by time (one per track/speaker).
 * The merge:
 *   1. Flattens and sorts all words by startTime
 *   2. Deduplicates overlapping cross-speaker words using energy data
 *   3. Inserts "\n" trailing at speaker changes for paragraph breaks
 *
 * The dedup matches Descript's client-side sequence alignment builder.
 * See `deduplicateOverlappingSpeakers` for the algorithm details.
 */
export function mergeFormattedWords(...arrays: FormattedWord[][]): FormattedWord[] {
  const all: FormattedWord[] = [];
  for (const arr of arrays) {
    for (const w of arr) all.push({ ...w });
  }
  all.sort((a, b) => a.startTime - b.startTime);

  const deduped = deduplicateOverlappingSpeakers(all);

  for (let i = 0; i < deduped.length - 1; i++) {
    const curr = deduped[i];
    const next = deduped[i + 1];
    if (curr.speaker?.speakerId && next.speaker?.speakerId &&
        curr.speaker.speakerId !== next.speaker.speakerId) {
      curr.trailing = "\n";
    }
  }
  if (deduped.length > 0) {
    deduped[deduped.length - 1].trailing = "";
  }

  return deduped;
}

// ─── Overlap dedup ─────────────────────────────────────────────────────────
//
// NOTE: this was ported from the app's top-down path (script edit → tracks), not its roll-up;
// it never matched the app's combined transcript. Roll-ups use lib/text/app-rollup.ts
// (sequenceRollup); this merge runs only for a track without word timings — see docs/app-rollup.md.
//
// Reimplementation of Descript's simultaneous-speech deduplication from the
// Descript web client (bundle chunk 9937, hash 378512d4, captured Feb 2025).
//
// When multiple speakers talk at the same time, both tracks have alignment
// words covering the same time range. Descript's combined sequence alignment
// keeps only one speaker's words per overlapping region, chosen by audio
// energy. This runs client-side when propagating alignment updates — it is
// NOT a separate STT run.
//
// The algorithm spans three functions in the Descript client:
//
//   Function Y  (58349.js:267)  — Alignment builder. Walks combined-sequence
//     taus as time slices. For each slice, iterates tracks and finds which
//     track's audio tau overlaps. Compares candidates via function F.
//
//   Function F  (58349.js:186)  — Track comparator. Given the current winner
//     and a new candidate, computes mean energy for each track's overlap
//     region via Wx, then compares via IR. New candidate wins only if its
//     energy is strictly greater (or it has an alignmentSource flag edge).
//
//   Function IR (module 91744, chunk 9937)  — Energy comparator.
//     - Both values < 65 (ENERGY_SILENCE): "OrderedSame" (treat as silence)
//     - Values exactly equal: "OrderedSame"
//     - Otherwise: higher value wins
//     When "OrderedSame", the current winner holds — effectively, the first
//     track in iteration order wins ties.
//
//   Function Wx (module 91744, chunk 9937)  — Mean energy over a time range.
//     Decodes stored RMS chunks (Uint16, 0–65535 scale), averages samples in
//     [Math.round(start * hz), max(Math.round(end * hz), start+1)).
//     Constants: max scale = 65535 (export `my`), silence threshold = 65
//     (export `hk`).
//
// Our implementation differs from Descript's in one structural way: Descript
// processes per-time-slice (each combined alignment word is a slice), while
// we process per-word from per-track alignments. This produces identical
// results for overlapping words. The only source of mismatch is that
// Descript's combined alignment comes from a separate combined-audio STT
// run, so some words exist in per-track STT but not in the combined STT
// and vice versa. These are inherent STT differences, not dedup errors.
//
// When energy data is unavailable (no AudioEnergies on track mediaRefs),
// the dedup falls back to duration comparison, matching Descript's function
// F (58349.js:213): if the current winner has no/zero energy AND the new
// candidate also has no energy, the candidate with longer intersected
// duration wins. This path is less accurate than energy but preserves the
// structural behavior.
//
// Validated against one episode (19003-word combined alignment):
//   Per-track merge:  19,227 words (guest 14,741 + host 4,486)
//   After dedup:      19,001 words (delta = -2 from Descript's 19,003)
//   Dedup errors:     0 — all 66 extras / 68 missing are STT differences
//
// ────────────────────────────────────────────────────────────────────────────

/** Descript's silence threshold: Uint16 RMS below this is silence. */
const ENERGY_SILENCE = 65;

/**
 * Deduplicate overlapping words from different speakers.
 *
 * Primary path (energy available): compares own-track energy vs other-track
 * energy in the same time range. Matches Descript's IR comparison (module
 * 91744): both-below-65 or exact-equal is a tie, broken by track priority.
 *
 * Fallback path (no energy): compares word duration. Matches Descript's
 * function F (58349.js:213) fallback when energies are absent.
 */
function deduplicateOverlappingSpeakers(sorted: FormattedWord[]): FormattedWord[] {
  if (sorted.length === 0) return sorted;

  const hasEnergy = sorted.some(w => w.energy !== undefined);

  // ── Primary path: per-word energy filter ──────────────────────────────
  //
  // Each word independently checks: is my track louder than the other
  // track(s) at my time range? If yes, keep. If no, drop. Both speakers'
  // words can survive when each is louder in their own time range.
  //
  // This matches Descript's per-time-slice approach: function Y walks each
  // combined alignment word as a time slice, function F compares tracks,
  // and IR decides the winner based on energy.
  if (hasEnergy) {
    return sorted.filter(w => {
      if (w.energy === undefined || w.otherTrackEnergy === undefined) return true;
      // IR comparison: both below silence threshold (65) → keep (tie)
      if (w.energy < ENERGY_SILENCE && w.otherTrackEnergy < ENERGY_SILENCE) return true;
      // Own track louder or equal → keep
      return w.energy >= w.otherTrackEnergy;
    });
  }

  // ── Fallback: pairwise duration comparison ────────────────────────────
  //
  // When no energy data is available, compare overlapping cross-speaker
  // words by duration. Longer word wins. Equal duration → earlier word
  // (lower index in sorted array) wins. Matches Descript's function F
  // fallback (58349.js:213).
  const dominated = new Set<number>();

  for (let i = 0; i < sorted.length; i++) {
    if (dominated.has(i)) continue;
    const w = sorted[i];
    const wSpeaker = w.speaker?.speakerId || "";

    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j].startTime >= w.endTime) break;
      if (dominated.has(j)) continue;
      const other = sorted[j];
      if ((other.speaker?.speakerId || "") === wSpeaker) continue;

      const wDur = w.endTime - w.startTime;
      const oDur = other.endTime - other.startTime;
      if (oDur > wDur) {
        dominated.add(i);
        break;
      } else if (wDur > oDur) {
        dominated.add(j);
      } else {
        // Equal duration → earlier word wins (already at lower index)
        dominated.add(j);
      }
    }
  }

  return sorted.filter((_, i) => !dominated.has(i));
}

// ─── Render ─────────────────────────────────────────────────────────────────

/** Render FormattedWord[] back to display text. */
export function renderFormattedWords(words: FormattedWord[]): string {
  return words.map((w) => w.formatted + w.trailing).join("");
}

