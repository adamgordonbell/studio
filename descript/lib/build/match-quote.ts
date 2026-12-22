/**
 * match-quote.ts — where a draft line's words are on the tape, by comparing words.
 *
 * The word searches the cascade's free steps are made of (exact, unique, fuzzy), the gap rules
 * they share, and the `MatchPath` labels. Nothing here calls out: looking for a line by what it
 * means is llm-match.ts, behind the `FindPassages` seam in match-cascade.ts.
 */

import { splitHyphens, wordKey } from "../word-key.js";
import type { AlignmentWord, AudioTime, MatchResult, SpeakerAlignment } from "../types.js";
import { asAudioTime, asConfidence, passagesOf, withFirstPassage } from "../types.js";

/**
 * Textual adjacency in a speaker-filtered corpus is NOT temporal adjacency:
 * consecutive kept words of one speaker can sit minutes apart in real time
 * (the other speaker holds the timeline in between, and cross-talk dedup can
 * remove a speaker's own dominated words). Observed: one speaker's corpus read
 * "...or something it all adds up Out of those three..." as adjacent text,
 * the LLM returned those 8 words as one passage, and the exact-substring
 * locator stamped a tau spanning 83s of real time — swallowing 6 of the other speaker's
 * lines. Guard both sides: the locator rejects matches with an internal
 * word-to-word gap above this threshold, and the LLM prompt renders such
 * gaps as visible [...] breaks.
 */
export const MAX_INTRA_MATCH_GAP_SECONDS = 3;

/**
 * Occupancy probe for gap classification: returns true when any alignment
 * word (ANY speaker, full combined timeline) overlaps the open interval
 * (gapStart, gapEnd). Built once per build from the combined alignment —
 * see `makeGapOccupancy`.
 */
export type GapOccupancy = (gapStart: number, gapEnd: number) => boolean;

/**
 * Ceiling for an UNOCCUPIED gap (crosstalk-gate mute / dead air inside one
 * speaker's utterance). Observed: the dominance gate mutes the partner's bleed
 * mid-line, leaving 3–5s of empty timeline inside a single spoken sentence;
 * those lines are legitimate placements (the tau plays the silence, which
 * silence-trim / refine-loud-cuts handle downstream). Occupied gaps (the
 * other speaker holds the timeline — the cross-speaker stitching hazard) stay
 * capped at MAX_INTRA_MATCH_GAP_SECONDS regardless.
 */
export const MAX_UNOCCUPIED_GAP_SECONDS = 15;

/**
 * Build a GapOccupancy probe from a full (all-speaker) alignment. Words are
 * sorted by startTime once; each probe is a binary search + short scan.
 */
export function makeGapOccupancy(allWords: readonly { startTime: number; endTime: number }[]): GapOccupancy {
  const sorted = [...allWords].sort((a, b) => a.startTime - b.startTime);
  const starts = sorted.map((w) => w.startTime);
  const EPS = 0.05;
  return (gapStart, gapEnd) => {
    // first word with startTime >= gapStart - could still overlap from before;
    // scan a small back-window since word durations are short.
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < gapStart - 30) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < sorted.length && sorted[i].startTime < gapEnd - EPS; i++) {
      if (sorted[i].endTime > gapStart + EPS && sorted[i].startTime < gapEnd - EPS) return true;
    }
    return false;
  };
}

/**
 * Word indices `i` where a temporal discontinuity (> threshold) separates
 * word i from word i+1. Computed on the same word list the transcript
 * string is built from, so indices line up 1:1.
 */
export function computeGapBreaks(
  words: readonly { startTime: number; endTime: number }[],
  thresholdSeconds: number = MAX_INTRA_MATCH_GAP_SECONDS,
): Set<number> {
  const breaks = new Set<number>();
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i + 1].startTime - words[i].endTime > thresholdSeconds) breaks.add(i);
  }
  return breaks;
}

/**
 * True when the matched word range [startIdx, endIdx] crosses a fatal temporal gap.
 *
 * Without `gapOccupied`, any gap > MAX_INTRA_MATCH_GAP_SECONDS is fatal (legacy
 * behavior). With it, a gap is fatal only when the combined timeline is OCCUPIED
 * inside it (the other speaker's words — the cross-speaker stitching hazard) or when an
 * empty gap exceeds MAX_UNOCCUPIED_GAP_SECONDS (dead air / distinct takes).
 */
export function hasInternalGap(
  alignment: readonly AlignmentWord[],
  startIdx: number,
  endIdx: number,
  gapOccupied?: GapOccupancy,
): boolean {
  for (let i = startIdx; i < endIdx; i++) {
    const gap = alignment[i + 1].startTime - alignment[i].endTime;
    if (gap > MAX_INTRA_MATCH_GAP_SECONDS) {
      if (!gapOccupied) return true;
      if (gap > MAX_UNOCCUPIED_GAP_SECONDS) return true;
      if (gapOccupied(alignment[i].endTime, alignment[i + 1].startTime)) return true;
    }
  }
  return false;
}

/**
 * Clamp an LLM-returned passage to the draft's own boundary words.
 *
 * The prompt asks for the messy verbatim transcript run for the draft's
 * content — fillers and false starts INSIDE the run are wanted. But the
 * model sometimes keeps transcribing past where the draft stops when the
 * speaker's next words feel like "the same unbroken utterance" (observed:
 * draft ended "...at the company a", passage continued "Is it A Corp? ...
 * Acme Corp", widening the tau 10s over the next two dialogue lines).
 *
 * Strategy: locate the draft's last K words inside the passage (in order,
 * tolerating a few interleaved fillers) and cut everything after them;
 * symmetric for the head. No-op when the boundary words aren't found (e.g.
 * a multi-passage piece that doesn't contain the draft's ends, or a
 * paraphrase) — clamping only ever removes text it can anchor.
 */
const CLAMP_ANCHOR_WORDS = 3;
const CLAMP_FILLER_TOLERANCE = 2;

export function clampPassageToDraft(draftText: string, passage: string): string {
  const draftWords = draftText.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (draftWords.length === 0) return passage;
  const pTokens = passage.split(/\s+/).filter(Boolean);
  const pNorm = pTokens.map(normalizeWord);
  const K = Math.min(CLAMP_ANCHOR_WORDS, draftWords.length);

  // Tail: collect every place the draft's final K words appear in order.
  // The tail anchor can legitimately re-occur (observed: "...at the company A"
  // then later "The big company A Corp"), so among candidates pick the one
  // whose resulting passage length is closest to the draft's — a faithful
  // passage is the draft plus a few fillers, an over-capture is much longer.
  const tail = draftWords.slice(draftWords.length - K);
  const tailCandidates: number[] = [];
  for (let j = pNorm.length - 1; j >= K - 1; j--) {
    if (pNorm[j] !== tail[K - 1]) continue;
    let ti = K - 2;
    let pi = j - 1;
    let ok = true;
    while (ti >= 0) {
      let gap = 0;
      while (pi >= 0 && pNorm[pi] !== tail[ti] && gap < CLAMP_FILLER_TOLERANCE + 1) {
        pi--;
        gap++;
      }
      if (pi < 0 || pNorm[pi] !== tail[ti]) {
        ok = false;
        break;
      }
      pi--;
      ti--;
    }
    if (ok) tailCandidates.push(j);
  }

  // Head: find the FIRST place the draft's opening K words appear in order.
  const head = draftWords.slice(0, K);
  let headStart = -1;
  for (let i = 0; i + K - 1 < pNorm.length && headStart === -1; i++) {
    if (pNorm[i] !== head[0]) continue;
    let hi = 1;
    let pi = i + 1;
    let ok = true;
    while (hi < K) {
      let gap = 0;
      while (pi < pNorm.length && pNorm[pi] !== head[hi] && gap < CLAMP_FILLER_TOLERANCE + 1) {
        pi++;
        gap++;
      }
      if (pi >= pNorm.length || pNorm[pi] !== head[hi]) {
        ok = false;
        break;
      }
      pi++;
      hi++;
    }
    if (ok) headStart = i;
  }

  const start = headStart === -1 ? 0 : headStart;
  let end = pTokens.length - 1;
  if (tailCandidates.length > 0) {
    let bestDiff = Infinity;
    for (const j of tailCandidates) {
      if (j < start) continue;
      const diff = Math.abs(j - start + 1 - draftWords.length);
      // Ties keep the longer passage (later end).
      if (diff < bestDiff || (diff === bestDiff && j > end)) {
        bestDiff = diff;
        end = j;
      }
    }
    if (bestDiff === Infinity) end = pTokens.length - 1;
  }
  if (start > end) return passage; // anchors crossed — don't guess
  if (start === 0 && end === pTokens.length - 1) return passage;
  return pTokens.slice(start, end + 1).join(" ");
}

/**
 * Where a run of whole words occurs in a list of words: `[first, last]` indices into `keys`. Both
 * sides are word keys, so punctuation and case don't count, but a word is only ever itself
 * ("experiment" is not in "experiments"). An empty key is no word and is stepped over.
 */
export function wordRuns(want: readonly string[], keys: readonly string[]): [number, number][] {
  const words = want.filter(Boolean);
  if (words.length === 0) return [];
  const at: number[] = [];
  keys.forEach((k, i) => {
    if (k) at.push(i);
  });
  const runs: [number, number][] = [];
  for (let i = 0; i + words.length <= at.length; i++) {
    let j = 0;
    while (j < words.length && keys[at[i + j]] === words[j]) j++;
    if (j === words.length) runs.push([at[i], at[i + j - 1]]);
  }
  return runs;
}

/**
 * If `draftText`'s words appear exactly once in `transcript`, return the matching transcript words.
 * Otherwise null. An apostrophe counts as punctuation here ("dont" is "don't").
 *
 * Catches conversational beats and verbatim pull-quotes that the embedding pre-filter
 * misses (low semantic signal on short queries). Multi-occurrence (retake, common
 * phrase) falls through to null — the caller should defer to embedding+LLM, which
 * knows to pick the latest take.
 */
export function findUniqueSubstringMatch(draftText: string, transcript: string): string | null {
  const key = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, "");
  const words = transcript.split(/\s+/);
  const runs = wordRuns(draftText.split(/\s+/).map(key), words.map(key));
  return runs.length === 1 ? words.slice(runs[0][0], runs[0][1] + 1).join(" ") : null;
}

/**
 * Match-tier tags describing what happened to a segment during matching.
 * Single source of truth: `MATCH_PATH_INFO` below holds the display label
 * and description for each tag. The `MatchPath` type and the keys of
 * `BuildCompositionStats.matchPaths` are both derived from this table.
 *
 * Order of `MATCH_PATHS` is the order rows appear in the build summary.
 */
export const MATCH_PATHS = [
  "time-anchor",
  "next-line",
  "unique-substring",
  "extra-words",
  "whole-recording",
  "glued-words",
  "llm",
  "anchor-rescue",
  "gap-bridge",
  "skip-narration",
  "no-mapping",
] as const;

export type MatchPath = (typeof MATCH_PATHS)[number];

export const MATCH_PATH_INFO: Record<MatchPath, { label: string; description: string }> = {
  "time-anchor":      { label: "Time anchor",      description: "Step 0 — draft {@t} anchor, nearest occurrence in its window, free" },
  "next-line":        { label: "Next-line",        description: "Tier 0 — localized verbatim, free" },
  "unique-substring": { label: "Unique substring", description: "Tier 2a — verbatim pull-quote, free" },
  "extra-words":      { label: "Extra words",      description: "every draft word in order, a few extra on tape, one place, free" },
  "whole-recording":  { label: "Whole recording",  description: "Tier 0's fuzzy match outside its window, one place, free" },
  "glued-words":      { label: "Glued words",      description: "same letters, other word breaks, one place, free" },
  "llm":              { label: "LLM",              description: "Tier 2c+d — embedding pre-filter + LLM extract" },
  "anchor-rescue":    { label: "Anchor rescue",    description: "post-pass — fragment placed between matched neighbors" },
  "gap-bridge":       { label: "Gap bridge",       description: "post-pass — dominated cross-talk fragment placed as the gap between its neighbours" },
  "skip-narration":   { label: "Skip-narration",   description: "--skip-narration mode → script clip" },
  "no-mapping":       { label: "No mapping",       description: "no speaker mapping → missed" },
};

export function newMatchPathCounters(): Record<MatchPath, number> {
  const counters = {} as Record<MatchPath, number>;
  for (const p of MATCH_PATHS) counters[p] = 0;
  return counters;
}

// ─── Tier helpers: text → timestamps ────────────────────────────────────────
//
// Below this line: tier helpers that turn draft text + an alignment slice
// into a MatchResult. Strategies in `match-cascade.ts` wrap these; the
// cascade orchestrator (`locateOne`) drives the order.

/**
 * A word's key: the one word-comparison rule (`lib/word-key.ts`). The exact tier compares
 * these keys; the fuzzy tiers score them. Hyphens and dashes are word breaks on both sides of
 * matching (`splitHyphens` on the draft text, `splitAlignmentHyphens` in build-composition on the
 * alignment): the STT glues compounds into one token ("best-known") while drafts write the words
 * apart.
 */
export function normalizeWord(w: string): string {
  return wordKey(w || "");
}

export { splitHyphens };

const keyCache = new WeakMap<readonly AlignmentWord[], readonly string[]>();
/** Each word's key, in order; kept per word list, which every step searches again for every line. */
export function keysOf(words: readonly AlignmentWord[]): readonly string[] {
  let keys = keyCache.get(words);
  if (!keys) keyCache.set(words, (keys = words.map((w) => normalizeWord(w.word))));
  return keys;
}

/**
 * Score how well two words match (0-1).
 * Exact = 1, prefix/suffix = 0.8, edit-distance based otherwise.
 */
export function wordSimilarity(a: string, b: string): number {
  a = normalizeWord(a);
  b = normalizeWord(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.startsWith(b) || b.startsWith(a)) return 0.8;
  if (Math.abs(a.length - b.length) > 3) return 0;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  let dist = 0;
  for (let i = 0; i < maxLen; i++) {
    if (a[i] !== b[i]) dist++;
  }
  return Math.max(0, 1 - dist / maxLen);
}

/** The keys of a passage's words, in order; a token that is no word is left out. */
function passageWords(passage: string): string[] {
  return passage.split(/\s+/).map(normalizeWord).filter(Boolean);
}

/**
 * Phase 1 — verbatim search inside the alignment: the passage's words, whole words, in one run
 * (case + punctuation insensitive, apostrophes preserved).
 *
 * With `preferredTime`, picks the occurrence whose audio start-time is closest. Without, returns
 * the first occurrence.
 *
 * Returns null if the passage isn't found verbatim.
 */
export function findExactSubstring(
  passage: string,
  alignment: AlignmentWord[],
  preferredTime?: AudioTime,
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  if (!passage || alignment.length === 0) return null;
  const pWords = passageWords(passage);
  if (pWords.length === 0) return null;

  // Textually contiguous ≠ temporally contiguous (speaker-filtered corpus):
  // skip occurrences that stitch words across a real-time gap.
  const occurrences = wordRuns(pWords, keysOf(alignment))
    .filter(([first, last]) => !hasInternalGap(alignment, first, last, gapOccupied))
    .map(([startWordIdx, endWordIdx]) => ({
      startWordIdx,
      endWordIdx,
      startTime: alignment[startWordIdx].startTime,
    }));

  if (occurrences.length === 0) return null;

  let chosen = occurrences[0];
  if (preferredTime !== undefined && occurrences.length > 1) {
    chosen = occurrences.reduce((best, occ) =>
      Math.abs(occ.startTime - preferredTime) < Math.abs(best.startTime - preferredTime) ? occ : best,
    );
  }

  return {
    startTime: asAudioTime(alignment[chosen.startWordIdx].startTime),
    endTime: asAudioTime(alignment[chosen.endWordIdx].endTime),
    confidence: asConfidence(1.0),
  };
}

/**
 * Phase 2 — Smith-Waterman fuzzy local alignment with pointer-matrix
 * traceback for precise boundaries.
 *
 * Handles contractions ("it's" vs "it is"), missing/extra fillers ("uh",
 * "you know"), and minor STT noise. Word similarity: exact = 1.0,
 * apostrophe-strip-equal = 0.9, prefix-match = 0.7, otherwise 0.
 *
 * Pointer encoding: 0 = stop, 1 = diag (match), 2 = up (extra alignment
 * word — gap in passage), 3 = left (passage word with no alignment match).
 *
 * Returns null when best confidence falls below 0.5.
 */
export function smithWatermanFuzzy(
  passage: string,
  alignment: AlignmentWord[],
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  if (!passage || alignment.length === 0) return null;
  const pWords = passageWords(passage);
  if (pWords.length === 0) return null;

  const normWords = keysOf(alignment);
  const n = normWords.length;
  const m = pWords.length;

  const wsim = (a: string, b: string): number => {
    if (a === b) return 1;
    if (a.replace(/'/g, "") === b.replace(/'/g, "")) return 0.9;
    if (a.length >= 2 && b.length >= 2 && (a.startsWith(b) || b.startsWith(a))) return 0.7;
    return 0;
  };

  // A recording says the same few thousand words over and over: compare each with the passage once.
  const ids = new Map<string, number>();
  const wordId = normWords.map((w) => {
    let id = ids.get(w);
    if (id === undefined) ids.set(w, (id = ids.size));
    return id;
  });
  const sims = new Float64Array(ids.size * m);
  for (const [w, id] of ids) pWords.forEach((p, j) => (sims[id * m + j] = wsim(w, p)));

  const MATCH_SCORE = 2;
  const MISMATCH_PENALTY = -2;
  const GAP_PENALTY = -1;

  const ptr = new Uint8Array((n + 1) * (m + 1));
  let bestCell = { score: 0, ai: 0, pj: 0 };
  let prev = new Float32Array(m + 1);
  let curr = new Float32Array(m + 1);

  for (let i = 1; i <= n; i++) {
    curr.fill(0);
    const row = wordId[i - 1] * m;

    for (let j = 1; j <= m; j++) {
      const sim = sims[row + j - 1];
      const matchScore = prev[j - 1] + (sim > 0 ? MATCH_SCORE * sim : MISMATCH_PENALTY);
      const gapAlign = curr[j - 1] + GAP_PENALTY;
      const gapPassage = prev[j] + GAP_PENALTY;

      const best = Math.max(0, matchScore, gapAlign, gapPassage);
      curr[j] = best;

      let p: number;
      if (best <= 0) p = 0;
      else if (best === matchScore) p = 1;
      else if (best === gapPassage) p = 2;
      else p = 3;
      ptr[i * (m + 1) + j] = p;

      if (best > bestCell.score) {
        bestCell = { score: best, ai: i, pj: j };
      }
    }

    [prev, curr] = [curr, prev];
  }

  const maxPossible = m * MATCH_SCORE;
  const confidence = Math.min(1, bestCell.score / maxPossible);
  if (confidence < 0.5) return null;

  const endWordIdx = bestCell.ai - 1;

  // Traceback: walk pointers backward to find the first diag (match) cell.
  let startWordIdx = endWordIdx;
  let ti = bestCell.ai;
  let tj = bestCell.pj;
  while (ti > 0 && tj > 0) {
    const p = ptr[ti * (m + 1) + tj];
    if (p === 0) break;
    if (p === 1) {
      startWordIdx = ti - 1;
      ti--;
      tj--;
    } else if (p === 2) {
      ti--;
    } else {
      tj--;
    }
  }

  // Same temporal-contiguity rule as findExactSubstring: a fuzzy match that
  // stitches words across a real-time gap is not a placeable utterance.
  if (hasInternalGap(alignment, startWordIdx, endWordIdx, gapOccupied)) return null;

  return {
    startTime: asAudioTime(alignment[startWordIdx].startTime),
    endTime: asAudioTime(alignment[endWordIdx].endTime),
    confidence: asConfidence(confidence),
  };
}

/**
 * Convert a verbatim passage into a MatchResult: try exact substring first
 * (confidence 1.0), then Smith-Waterman fuzzy (confidence ≥ 0.5). With
 * `preferredTime`, exact-match disambiguates multi-occurrences by audio-time
 * proximity. SW fuzzy doesn't use the hint — it operates on the alignment
 * passed in, which callers (e.g. Tier 0) typically pre-slice.
 */
export function passageToTimestamps(
  passage: string,
  alignment: SpeakerAlignment,
  preferredTime?: AudioTime,
  gapOccupied?: GapOccupancy,
): MatchResult | null {
  return (
    findExactSubstring(passage, alignment, preferredTime, gapOccupied) ??
    smithWatermanFuzzy(passage, alignment, gapOccupied)
  );
}

/**
 * Tier 0 — localized verbatim "next-line" shortcut.
 *
 * Slice alignment to `[priorEnd, priorEnd + 60s]` and search for the draft
 * text in that window. Window starts strictly at priorEnd, so SW fuzzy can't
 * lock onto an earlier local optimum (the "backward-wrap" wrong-occurrence
 * mode, seen three times in one interview). Verbatim substring is preferred
 * (confidence 1.0); fuzzy admitted at threshold 0.95 to absorb STT noise /
 * contractions / fillers. Below 0.95 falls through to later tiers.
 */
export const NEXT_LINE_WINDOW_SECONDS = 60;
export const NEXT_LINE_FUZZY_THRESHOLD = 0.95;

export function tryNextLineMatch(
  matchText: string,
  alignment: SpeakerAlignment,
  priorEnd: AudioTime | undefined,
): MatchResult | null {
  if (priorEnd === undefined) return null;
  const windowEnd = priorEnd + NEXT_LINE_WINDOW_SECONDS;
  const sliced = alignment.filter((w) => w.startTime >= priorEnd && w.startTime < windowEnd) as SpeakerAlignment;
  if (sliced.length === 0) return null;

  const result = passageToTimestamps(matchText, sliced);
  if (!result || result.confidence < NEXT_LINE_FUZZY_THRESHOLD) return null;
  return result;
}



/**
 * Immediate-retake preference for recorded narration. A narrator who says a line, then says the
 * same words again right away, means the second one ("last complete take wins"). The exact tier's
 * time-proximity disambiguation picks the copy nearest the previous clip — i.e. the FIRST of a
 * back-to-back pair — so after matching, hop forward while the same normalized words start again
 * within `windowSec` of the current copy's end. Single-passage matches only; returns the input
 * unchanged when there is no immediate retake. Also trims a restart inside the match (see below).
 * `hop: false` keeps the trim but never moves to a later take — for a `{@t}`-anchored line, whose
 * anchor already says which take it is (`descript pin`).
 */
export function preferImmediateRetake(
  match: MatchResult,
  alignment: AlignmentWord[],
  windowSec = 6,
  opts?: { hop?: boolean },
): MatchResult {
  if (passagesOf(match).length > 1) return match;
  const norm = keysOf(alignment);
  const idx = alignment.findIndex((w) => w.startTime >= match.startTime - 0.02);
  if (idx < 0) return match;
  let end = idx;
  while (end < alignment.length && alignment[end].endTime <= match.endTime + 0.02) end++;
  // Restart INSIDE the match ("then she wants to change standup — currently the team don't — then
  // she wants to change standup, typing in…"): the fuzzy tier spans both, and assembly plays the
  // abandoned start. If the match's opening words recur within `windowSec` inside the span, start there.
  const P = 4;
  if (end - idx > 2 * P) {
    const head = norm.slice(idx, idx + P).join(" ");
    let restart = idx;
    for (let j = idx + P; j + P <= end && alignment[j].startTime - alignment[idx].startTime <= windowSec * 2; j++) {
      if (norm.slice(j, j + P).join(" ") === head) restart = j;
    }
    if (restart !== idx) {
      const startTime = alignment[restart].startTime as AudioTime;
      return withFirstPassage(match, { startTime });
    }
  }
  const n = end - idx;
  if (n < 3 || opts?.hop === false) return match;
  // Compare with word breaks removed: the transcriber splits words differently across takes
  // ("stand up" in one, "standup" in the next).
  const key = norm.slice(idx, end).join("");
  /** End index (exclusive) of a run starting at j whose joined words equal `key`, else -1. */
  const runAt = (j: number): number => {
    let acc = "";
    for (let k = j; k < alignment.length; k++) {
      acc += norm[k];
      if (acc === key) return k + 1;
      if (acc.length >= key.length || !key.startsWith(acc)) return -1;
    }
    return -1;
  };
  let cur = { start: idx, end };
  for (;;) {
    const curEndTime = alignment[cur.end - 1].endTime;
    let next = -1;
    let nextEnd = -1;
    for (let j = cur.end; j < alignment.length && alignment[j].startTime - curEndTime <= windowSec; j++) {
      const e = runAt(j);
      if (e > 0) { next = j; nextEnd = e; break; }
    }
    if (next < 0) break;
    cur = { start: next, end: nextEnd };
  }
  if (cur.start === idx) return match;
  const startTime = alignment[cur.start].startTime as AudioTime;
  const endTime = alignment[cur.end - 1].endTime as AudioTime;
  return withFirstPassage(match, { startTime, endTime });
}
