/**
 * near-verbatim.ts — where a line is on the tape when the tape is not word for word the draft.
 *
 * Three searches, each for one way a transcript differs from a draft that quotes it: the tape has
 * words the draft left out, a word is misheard, or words are joined up differently. Each returns
 * EVERY place it finds, and chooses none. `placesByWay` is the three and the exact search together.
 */

import type { RefT } from "../clock-types.js";
import { getOrMake, pushTo } from "../maps.js";
import type { AlignmentWord, MatchResult, SpeakerAlignment } from "../types.js";
import { asConfidence } from "../types.js";
import { hasInternalGap, keysOf, FUZZY_THRESHOLD, normalizeWord, passageToTimestamps, wordRuns, type GapOccupancy } from "./match-quote.js";

/** A shorter line has too few words to say where it is, once it need not be word for word. */
export const PLACE_MIN_WORDS = 4;
/** Extra tape words allowed, as a share of the line; one is always allowed. */
export const EXTRA_WORDS_SHARE = 0.2;

/** The words of a list that are words, looked up once: every line of a draft is looked for in the same few lists. */
interface Said {
  /** By word, apostrophes aside: which of them say it. */
  where: ReadonlyMap<string, readonly number[]>;
  keys: readonly string[];
  bare: readonly string[];
  /** Each one's index in the list given. */
  at: readonly number[];
}
const saidIn = new WeakMap<readonly AlignmentWord<RefT>[], Said>();
const bare = (key: string): string => key.replaceAll("'", "");
const said = (words: readonly AlignmentWord<RefT>[]): Said =>
  getOrMake(saidIn, words, () => {
    const at: number[] = [], keys: string[] = [], where = new Map<string, number[]>();
    keysOf(words).forEach((k, i) => {
      if (!k) return;
      pushTo(where, bare(k), at.length);
      at.push(i);
      keys.push(k);
    });
    return { where, keys, bare: keys.map(bare), at };
  });
const wantOf = (text: string): string[] => text.split(/\s+/).map(normalizeWord).filter(Boolean);

const placeOf = (words: readonly AlignmentWord<RefT>[], first: number, last: number, confidence: number): MatchResult => ({
  startTime: words[first].startTime,
  endTime: words[last].endTime,
  confidence: asConfidence(confidence),
});

/**
 * Every place where all the line's words are said in order with a few extra words among them ("so
 * it's [like] this double layer thing"). Readings of one place overlap (a stutter gives several
 * starts): the one with fewest extra words stands for it, and two that tie are two places. The
 * confidence is the line's share of the words that play.
 */
export function extraWordPlaces(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const want = wantOf(text);
  if (want.length < PLACE_MIN_WORDS) return [];
  const allowed = Math.max(1, Math.floor(want.length * EXTRA_WORDS_SHARE));
  const { where, keys, at } = said(words);

  type Reading = { first: number; last: number; extra: number };
  const readings: Reading[] = [];
  for (const i of where.get(bare(want[0])) ?? []) {
    if (keys[i] !== want[0]) continue;
    let j = i;
    let extra = 0;
    let k = 1;
    while (k < want.length && ++j < keys.length && extra <= allowed) {
      if (keys[j] === want[k]) k++;
      else extra++;
    }
    if (k < want.length || extra > allowed) continue;
    if (hasInternalGap(words, at[i], at[j], gapOccupied)) continue;
    readings.push({ first: at[i], last: at[j], extra });
  }

  const out: MatchResult[] = [];
  for (let i = 0; i < readings.length; ) {
    let end = readings[i].last;
    const place: Reading[] = [];
    for (; i < readings.length && (place.length === 0 || readings[i].first <= end); i++) {
      place.push(readings[i]);
      end = Math.max(end, readings[i].last);
    }
    const fewest = Math.min(...place.map((r) => r.extra));
    for (const r of place) if (r.extra === fewest) out.push(placeOf(words, r.first, r.last, want.length / (want.length + r.extra)));
  }
  return out;
}

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Every run of whole tape words with the line's letters, however either side joins or splits its
 * words ("tictactoe" for "tic-tac-toe", "threestep" for "three step").
 */
export function compactRuns(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const want = letters(text);
  if (!want) return [];
  const { where, bare: keys, at } = said(words);
  const out: MatchResult[] = [];
  for (let n = 1; n <= want.length; n++) {
    for (const i of where.get(want.slice(0, n)) ?? []) {
      let got = "";
      for (let j = i; j < keys.length && got.length < want.length && want.startsWith(got); j++) {
        got += keys[j];
        if (got === want && !hasInternalGap(words, at[i], at[j], gapOccupied)) out.push(placeOf(words, at[i], at[j], 1));
      }
    }
  }
  out.sort((a, b) => a.startTime - b.startTime);
  return out;
}

/**
 * The share of the line's words the matched span must have. The fuzzy search can score a part of a
 * line highly; words cut out of the middle only add to the span, so they cannot fail this.
 */
const MIN_COVERAGE = 0.8;

/** What a fuzzy match has to pass wherever one is accepted: the score, and spanning the line. */
function nearVerbatim(r: MatchResult, text: string, words: readonly AlignmentWord<RefT>[]): boolean {
  const wanted = text.split(/\s+/).filter(Boolean).length;
  const spanned = words.filter((w) => w.startTime >= r.startTime - 0.01 && w.startTime < r.endTime + 0.01).length;
  return r.confidence >= FUZZY_THRESHOLD && spanned >= MIN_COVERAGE * wanted;
}

/**
 * The stretches of the tape, `[from, to)`, that could say the line nearly, for the slow search to read.
 *
 * At `FUZZY_THRESHOLD` a match may lose 0.1 a word; a half-heard word loses 0.6 and an extra one 1
 * (`smithWatermanFuzzy`), so at the most one word in six is wrong. Each wrong one spoils `run` of the runs of
 * `run` words the line has; a stretch with fewer of them than are then left, apostrophes aside, is no match.
 */
function likelyStretches(want: readonly string[], words: readonly AlignmentWord<RefT>[]): [number, number][] {
  const { where, bare: keys, at } = said(words);
  const wrong = Math.floor(want.length / 6), slack = Math.ceil(want.length * 0.1) + 5;
  const run = Math.min(4, Math.ceil((want.length - wrong) / (wrong + 1)));
  const least = Math.max(1, want.length - run + 1 - run * wrong);
  const found: { from: number; to: number; j: number }[] = [];
  for (let j = 0; j + run <= want.length; j++) {
    const seed = want.slice(j, j + run).map(bare);
    for (const i of where.get(seed[0]) ?? []) {
      if (seed.every((w, k) => keys[i + k] === w)) found.push({ from: Math.max(0, i - j - slack), to: Math.min(at.length - 1, i + want.length - j + slack), j });
    }
  }
  const out: { from: number; to: number; runs: Set<number> }[] = [];
  for (const { from, to, j } of found.sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && from <= last.to) {
      last.to = Math.max(last.to, to);
      last.runs.add(j);
    } else out.push({ from, to, runs: new Set([j]) });
  }
  return out.filter((s) => s.runs.size >= least).map((s) => [at[s.from], at[s.to] + 1]);
}

/** Every place the matcher's own search (exact, else fuzzy) accepts. */
function everyFuzzyPlace(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  return likelyStretches(wantOf(text), words).flatMap(([from, to]) => fuzzyPlacesIn(text, words.slice(from, to), gapOccupied));
}
/** The best one, then those either side of it. */
function fuzzyPlacesIn(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  if (words.length < text.split(/\s+/).filter(Boolean).length * 0.5) return []; // no whole line fits
  const r = passageToTimestamps(text, words as SpeakerAlignment, undefined, gapOccupied);
  if (!r || !nearVerbatim(r, text, words)) return [];
  const rest = [words.filter((w) => w.endTime <= r.startTime + 1e-3), words.filter((w) => w.startTime >= r.endTime - 1e-3)];
  return [r, ...rest.filter((ws) => ws.length < words.length).flatMap((ws) => fuzzyPlacesIn(text, ws, gapOccupied))];
}

/** Every place the words say the line word for word, in one go. */
export function exactPlaces(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const want = wantOf(text), { where, keys, at } = said(words);
  if (!want.length) return [];
  return (where.get(bare(want[0])) ?? [])
    .filter((i) => want.every((w, k) => keys[i + k] === w) && !hasInternalGap(words, at[i], at[i + want.length - 1], gapOccupied))
    .map((i) => placeOf(words, at[i], at[i + want.length - 1], 1));
}

/**
 * Every place where the line's words are its speaker's own words in a row, and the tape breaks off among
 * them: the other speaker has a turn there, or a long silence (`hasInternalGap`). One match of several
 * passages, a passage each side of a break, so that nothing between them plays.
 */
export function brokenPlaces(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const want = wantOf(text), { at } = said(words);
  return wordRuns(want, keysOf(words)).flatMap(([first, last]) => {
    const run = at.filter((i) => i >= first && i <= last);
    const starts = run.filter((i, k) => k === 0 || hasInternalGap(words, run[k - 1], i, gapOccupied));
    if (starts.length < 2) return [];
    const passages = starts.map((s, k) => placeOf(words, s, k + 1 < starts.length ? run[run.indexOf(starts[k + 1]) - 1] : last, 1));
    return [{ ...passages[0], llmSegments: passages.map(({ startTime, endTime }) => ({ startTime, endTime })) }];
  });
}

/** How a place says a line. */
export type Way = "exact" | "glued-words" | "extra-words" | "fuzzy";

/**
 * Every place the words say the line, and how, in time order. Where two readings overlap the closer one
 * stands: word for word, then other word breaks, then extra words, then a misheard word.
 */
export function placesByWay(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): { match: MatchResult; way: Way }[] {
  const out: { match: MatchResult; way: Way }[] = [];
  const searches = [["exact", exactPlaces], ["glued-words", compactRuns], ["extra-words", extraWordPlaces], ["fuzzy", everyFuzzyPlace]] as const;
  for (const [way, search] of searches) {
    const before = [...out];
    for (const match of search(text, words, gapOccupied)) {
      if (!(way === "exact" ? before : out).some((o) => match.startTime < o.match.endTime && match.endTime > o.match.startTime)) out.push({ match, way });
    }
  }
  return out.sort((a, b) => a.match.startTime - b.match.startTime);
}
export const allPlaces = (text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] =>
  placesByWay(text, words, gapOccupied).map((p) => p.match);
