/**
 * formatted-word.ts — Pair alignment words with formatted text,
 * merge multi-track formatted words, and render back to text.
 */

// FormattedWord and AlignmentWord types are duplicated here to avoid
// importing from ../types.js (architecture: text layer cannot import
// document model). The source of truth is lib/types.ts.

/** What a stretch of a recording is, in place of its words (lib/types.ts WordTag). */
export interface WordTag {
  category: "sound" | "silence" | "bleed";
  label: string;
  wordlessRepresentation?: string;
}

interface AlignmentWord<C extends number = number> {
  word: string;
  startTime: C;
  endTime: C;
  speaker?: { speakerId: string };
  attrs?: number;
  tag?: WordTag;
  extra?: unknown;
}

/** An alignment word's own flags (lib/types.ts WordFlags). */
export interface WordFlags {
  attrs?: number;
  tag?: WordTag;
  extra?: unknown;
}

/** The flags of an alignment word as its source holds them (an explicit 0 kept), or undefined
 *  when it has none. */
export function wordFlags(w: AlignmentWord): WordFlags | undefined {
  if (w.attrs === undefined && w.tag === undefined && w.extra === undefined) return undefined;
  return { ...(w.attrs !== undefined ? { attrs: w.attrs } : {}), ...(w.tag !== undefined ? { tag: w.tag } : {}), ...(w.extra !== undefined ? { extra: w.extra } : {}) };
}

export interface FormattedWord<C extends number = number> {
  bare: string;
  formatted: string;
  startTime: C;
  endTime: C;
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
  let norm = normalized.get(word);
  if (norm === undefined) {
    if (normalized.size >= 50_000) normalized.clear();
    normalized.set(word, (norm = normalize(word)));
  }
  return norm;
}

/** A project says the same few thousand words over and over, and every resolve pairs all of them. */
const normalized = new Map<string, string>();

function normalize(word: string): string {
  let w = word
    .replace(/\u2019/g, "'")
    .replace(/[^\w']/g, "")
    .toLowerCase();
  // Strip leading/trailing apostrophes (Descript does this)
  while (w.startsWith("'") || w.startsWith('"')) w = w.slice(1);
  while (w.endsWith("'") || w.endsWith('"')) w = w.slice(0, -1);
  // a word with no ASCII letter in it ("日本", "à") is a word all the same
  return w || word.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

/** A word as an alignment holds it: punctuation at its edges off, apostrophes, hyphens and every
 *  script's letters kept. */
export function bareFromFormatted(token: string): string {
  return token.replace(/^[^\p{L}\p{N}\p{M}_'’-]+/u, "").replace(/[^\p{L}\p{N}\p{M}_'’-]+$/u, "");
}

/** The words of a text, as `pairTextWithAlignment` counts them: a token with no word in it is none. */
export function extractWords(text: string): string[] {
  return text.split(/\s+/).map(normalizeWord).filter(Boolean);
}

// ─── Pair ───────────────────────────────────────────────────────────────────

/**
 * Pair formatted text with alignment words, producing FormattedWord[].
 *
 * Strict 1:1 lockstep: text token N must match alignment word N (normalized).
 * Punctuation-only tokens are absorbed into the previous word's trailing.
 * Throws on any mismatch with a diagnostic identifying the position and words.
 */
export function pairTextWithAlignment<C extends number>(
  formattedText: string,
  alignment: AlignmentWord<C>[],
): FormattedWord<C>[] {
  const result: FormattedWord<C>[] = [];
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

// ─── Render ─────────────────────────────────────────────────────────────────

/** Render FormattedWord[] back to display text. */
export function renderFormattedWords(words: FormattedWord[]): string {
  return words.map((w) => w.formatted + w.trailing).join("");
}

