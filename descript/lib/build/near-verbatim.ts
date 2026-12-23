/**
 * near-verbatim.ts — where a line is on the tape when the tape is not word for word the draft.
 *
 * Three searches, each for one way a transcript differs from a draft that quotes it: the tape has
 * words the draft left out, a word is misheard, or words are joined up differently. Each returns
 * EVERY place it finds, so the caller can refuse to choose between two. `allPlaces` is the three
 * and the exact search together: what a `{@t}` chooses from.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, MatchResult, SpeakerAlignment } from "../types.js";
import { asConfidence } from "../types.js";
import { hasInternalGap, keysOf, NEXT_LINE_FUZZY_THRESHOLD, normalizeWord, passageToTimestamps, wordRuns, type GapOccupancy } from "./match-quote.js";

/** A shorter line has too few words to say where it is, once it need not be word for word. */
export const PLACE_MIN_WORDS = 4;
/** Extra tape words allowed, as a share of the line; one is always allowed. */
export const EXTRA_WORDS_SHARE = 0.2;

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
  const want = text.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (want.length < PLACE_MIN_WORDS) return [];
  const allowed = Math.max(1, Math.floor(want.length * EXTRA_WORDS_SHARE));
  const said = keysOf(words).map((key, at) => ({ key, at })).filter((w) => w.key);

  type Reading = { first: number; last: number; extra: number };
  const readings: Reading[] = [];
  for (let i = 0; i + want.length <= said.length; i++) {
    if (said[i].key !== want[0]) continue;
    let j = i;
    let extra = 0;
    let k = 1;
    while (k < want.length && ++j < said.length && extra <= allowed) {
      if (said[j].key === want[k]) k++;
      else extra++;
    }
    if (k < want.length || extra > allowed) continue;
    if (hasInternalGap(words, said[i].at, said[j].at, gapOccupied)) continue;
    readings.push({ first: said[i].at, last: said[j].at, extra });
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

/**
 * The best place for the line and, if there is one, a second that is good enough too: the
 * matcher's own search (exact, else fuzzy) over all the words, then over those either side of what
 * it found. Two are all it takes to know there is a choice.
 */
export function fuzzyPlaces(
  text: string,
  words: readonly AlignmentWord<RefT>[],
  accept: (r: MatchResult) => boolean,
  gapOccupied?: GapOccupancy,
): MatchResult[] {
  const search = (ws: readonly AlignmentWord<RefT>[]): MatchResult | null => {
    const r = passageToTimestamps(text, ws as SpeakerAlignment, undefined, gapOccupied);
    return r && accept(r) ? r : null;
  };
  const best = search(words);
  if (!best) return [];
  const second =
    search(words.filter((w) => w.endTime <= best.startTime + 1e-3)) ??
    search(words.filter((w) => w.startTime >= best.endTime - 1e-3));
  return second ? [best, second] : [best];
}

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Every run of whole tape words with the line's letters, however either side joins or splits its
 * words ("tictactoe" for "tic-tac-toe", "threestep" for "three step").
 */
export function compactRuns(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const want = letters(text);
  if (!want) return [];
  const said = keysOf(words).map((k) => k.replaceAll("'", ""));
  const out: MatchResult[] = [];
  for (let i = 0; i < said.length; i++) {
    if (!said[i]) continue;
    let got = "";
    for (let j = i; j < said.length && got.length < want.length && want.startsWith(got); j++) {
      got += said[j];
      if (got === want && !hasInternalGap(words, i, j, gapOccupied)) out.push(placeOf(words, i, j, 1));
    }
  }
  return out;
}

/**
 * The share of the line's words the matched span must have. The fuzzy search can score a part of a
 * line highly; words cut out of the middle only add to the span, so they cannot fail this.
 */
const MIN_COVERAGE = 0.8;

/** What a fuzzy match has to pass wherever one is accepted: the score, and spanning the line. */
export function nearVerbatim(r: MatchResult, text: string, words: readonly AlignmentWord<RefT>[]): boolean {
  const wanted = text.split(/\s+/).filter(Boolean).length;
  const spanned = words.filter((w) => w.startTime >= r.startTime - 0.01 && w.startTime < r.endTime + 0.01).length;
  return r.confidence >= NEXT_LINE_FUZZY_THRESHOLD && spanned >= MIN_COVERAGE * wanted;
}

/** Every place the matcher's own search (exact, else fuzzy) accepts: the best one, then those either side of it. */
function everyFuzzyPlace(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  if (words.length < text.split(/\s+/).filter(Boolean).length * 0.5) return []; // no whole line fits
  const r = passageToTimestamps(text, words as SpeakerAlignment, undefined, gapOccupied);
  if (!r || !nearVerbatim(r, text, words)) return [];
  const rest = [words.filter((w) => w.endTime <= r.startTime + 1e-3), words.filter((w) => w.startTime >= r.endTime - 1e-3)];
  return [r, ...rest.filter((ws) => ws.length < words.length).flatMap((ws) => everyFuzzyPlace(text, ws, gapOccupied))];
}

/** Every place the words say the line word for word, in one go. */
export function exactPlaces(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  return wordRuns(text.split(/\s+/).map(normalizeWord), keysOf(words))
    .filter(([first, last]) => !hasInternalGap(words, first, last, gapOccupied))
    .map(([first, last]) => placeOf(words, first, last, 1));
}

/**
 * Every place the words say the line, however a free step of the cascade would accept it, in time
 * order. Where two readings overlap the closer one stands: word for word, then other word breaks,
 * then a misheard word, then extra words.
 */
export function allPlaces(text: string, words: readonly AlignmentWord<RefT>[], gapOccupied?: GapOccupancy): MatchResult[] {
  const out = exactPlaces(text, words, gapOccupied);
  for (const search of [compactRuns, everyFuzzyPlace, extraWordPlaces]) {
    for (const m of search(text, words, gapOccupied)) if (!out.some((o) => m.startTime < o.endTime && m.endTime > o.startTime)) out.push(m);
  }
  return out.sort((a, b) => a.startTime - b.startTime);
}
