/**
 * contiguous-take.ts — an ellipsis piece comes from the take its words are said in.
 *
 * A draft line split on `... ` is matched piece by piece, each piece on its own, the first
 * occurrence after the previous match winning (Tier 0, next-line). A short piece can then land
 * on an earlier instance of its words while the speaker says it and the next piece in one run:
 * "But ... this is all the possible states" took a "But" 25 s before the "But this is all…" on
 * the tape (episode 122, draft7), so the clip played a stray "But" from another sentence.
 *
 * So, after matching: when a piece's words are exactly the words the speaker says right before
 * the next piece's match (no long pause, no other speaker in between), that instance is the
 * piece's take. Right to left, so a chain of pieces follows its last one.
 */

import type { AlignmentWord, MatchResult } from "../types.js";
import { asAudioTime, asConfidence } from "../types.js";
import type { ScriptSegment } from "../script.js";
import { normalizeWord, splitHyphens, type GapOccupancy } from "./match-quote.js";

/** Longest pause (s) between two words for them to count as said in one run. */
export const CONTIGUOUS_JUNCTION_SECONDS = 1.0;

/**
 * The take of `passage` said RIGHT BEFORE the word starting at `nextStart`: the passage's words,
 * verbatim (normalized), are the corpus words immediately preceding that word, each pause
 * between them and into that word at most CONTIGUOUS_JUNCTION_SECONDS and holding no other
 * speaker's word (`gapOccupied`). Null when the words there differ or aren't said in one run.
 */
export function contiguousTakeBefore(
  passage: string,
  corpus: readonly AlignmentWord[],
  nextStart: number,
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  const pWords = passage.split(/\s+/).map(normalizeWord).filter(Boolean);
  const n = pWords.length;
  if (n === 0) return null;
  // the next piece's first word: the first corpus word starting at nextStart
  const k = corpus.findIndex((w) => w.startTime >= nextStart - 0.02);
  if (k < n) return null;
  if (Math.abs(corpus[k].startTime - nextStart) > 0.05) return null; // nextStart is not a word onset here
  for (let i = 0; i < n; i++) if (normalizeWord(corpus[k - n + i].word) !== pWords[i]) return null;
  for (let i = k - n; i < k; i++) {
    const gap = corpus[i + 1].startTime - corpus[i].endTime;
    if (gap > CONTIGUOUS_JUNCTION_SECONDS) return null;
    if (gap > 0.05 && gapOccupied?.(corpus[i].endTime, corpus[i + 1].startTime)) return null;
  }
  return {
    startTime: asAudioTime(corpus[k - n].startTime),
    endTime: asAudioTime(corpus[k - 1].endTime),
    confidence: asConfidence(1),
  };
}

export type ContiguousMove = { seg: ScriptSegment; from: MatchResult; to: MatchResult };

const stripContinuation = (text: string) => splitHyphens(text.replace(/^\s*(?:\.{3,}|…)\s+/, ""));

/**
 * The pieces (speech segments, draft order) whose match should move to the take said right
 * before the next piece's. A piece qualifies when it continues into the next segment
 * (`continuesAsParagraph`), both are the same speaker's quotes, both matched as one passage, and
 * it carries no `{@t}` anchor (a pinned take is kept). A move never goes before the previous
 * matched segment's end (draft order). Pure: returns the moves, the caller applies them.
 */
export function preferContiguousPieces(
  segments: readonly ScriptSegment[],
  opts: {
    matchOf: (seg: ScriptSegment) => MatchResult | null | undefined;
    corpusOf: (seg: ScriptSegment) => readonly AlignmentWord[] | undefined;
    gapOccupied?: GapOccupancy;
  },
): ContiguousMove[] {
  const moved = new Map<ScriptSegment, MatchResult>();
  const matchOf = (seg: ScriptSegment) => moved.get(seg) ?? opts.matchOf(seg);
  const moves: ContiguousMove[] = [];
  for (let si = segments.length - 2; si >= 0; si--) {
    const seg = segments[si];
    const next = segments[si + 1];
    if (!seg.continuesAsParagraph || seg.anchor !== undefined) continue;
    if (!seg.speaker || !next.speaker || seg.speaker.toLowerCase() !== next.speaker.toLowerCase()) continue;
    const a = matchOf(seg);
    const b = matchOf(next);
    if (!a || !b || a.llmSegments || b.llmSegments) continue;
    const corpus = opts.corpusOf(seg);
    if (!corpus) continue;
    const r = contiguousTakeBefore(stripContinuation(seg.text), corpus, b.startTime, opts.gapOccupied);
    if (!r || Math.abs(r.startTime - a.startTime) < 0.001) continue;
    let prevEnd = -Infinity;
    for (let j = si - 1; j >= 0; j--) {
      const m = matchOf(segments[j]);
      if (m) {
        prevEnd = m.endTime;
        break;
      }
    }
    if (r.startTime < prevEnd - 0.001) continue;
    moved.set(seg, r);
    moves.push({ seg, from: a, to: r });
  }
  return moves;
}
