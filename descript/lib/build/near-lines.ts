/**
 * near-lines.ts — a line whose words are on the tape in several places goes where the lines around it are.
 *
 * A draft is matched line by line, and a short line ("Yeah.") says nothing of where it is; but it is
 * part of a stretch of several lines that were said one after another. So such a line, with no
 * `{@t}`, means the place CLOSEST ON THE TAPE TO THE LINES AROUND IT. How far a place is: the seconds
 * from the end of the line before it to its start, or from its end to the start of the line after it,
 * whichever is less; it is after the one and before the other.
 *
 * When no place is within `NEXT_LINE_WINDOW_SECONDS` of either, the lines around do not say. The line
 * keeps the place the matcher gave it, or goes to the nearest one however far (now on either side of
 * them), the first when nothing around it is placed; and of takes said one straight after another the
 * last, as `descript pins` chooses. That is a
 * guess: the outcome has every place (`guess`), and `build`, `check`, `pull` and `apply` say so. A line with a
 * `{@t}` that is near none of its places goes to the one nearest that time, and is said too.
 *
 * The lines around are the nearest placed ones in the same recording, whoever speaks; a line of
 * another recording says nothing. Lines that are in one place, pinned, or a piece of a ` ... ` line
 * (closest-take.ts puts those) are where they are. The others are placed closest first, each then
 * being a line around the rest, so a row of short lines follows on.
 *
 * In: the draft's speech lines, their outcomes, the routes' words. Out: the outcomes, those lines
 * placed. One rule for every line of every source.
 */

import type { ScriptSegment } from "../script.js";
import { matchEnd, type AlignmentWord, type MatchResult, type SpeakerRoute } from "../types.js";
import type { RefT } from "../clock-types.js";
import { formatTime, formatTimeHundredths } from "../utils.js";
import { getOrMake } from "../maps.js";
import { matchText } from "./draft-model.js";
import { matchOf, placedAt, routeOf, type LineOutcome, type Outcomes } from "./line-outcome.js";
import { NEXT_LINE_WINDOW_SECONDS } from "./match-quote.js";
import { allPlaces, exactPlaces, PLACE_MIN_WORDS } from "./near-verbatim.js";
import type { RouteWords } from "./route-words.js";

const EPS = 0.05;

/** s — from the end of one take to the start of the next, in one run. */
export const REPEAT_WINDOW_SECONDS = 6;
/** Fewer words than this are said again for other reasons ("yeah", "I mean"). */
export const REPEAT_MIN_WORDS = 3;
export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** A line beside another: what it plays, and who says it. */
export interface Neighbour {
  match: MatchResult;
  speakerId?: string;
}
/** Of the places a line could be: the one closest to the line before it, to the line after it, and `s` away. */
export interface Around<P> {
  before?: { place: P; s: number };
  after?: { place: P; s: number };
}

/** Where a place starts and ends. */
type SpanOf<P> = (p: P) => { start: number; end: number };
export const matchSpan: SpanOf<MatchResult> = (m) => ({ start: m.startTime, end: matchEnd(m) });

/** s from the end of the line before to a place; undefined when the place is before it. Another
 *  speaker's line may still be going on. */
const sincePrev = (p: { start: number }, n: Neighbour, speakerId?: string): number | undefined => {
  const gap = p.start - matchEnd(n.match);
  return gap >= -EPS || (n.speakerId !== speakerId && p.start >= n.match.startTime) ? Math.abs(gap) : undefined;
};
/** The same from a place to the start of the line after. */
const untilNext = (p: { end: number }, n: Neighbour, speakerId?: string): number | undefined => {
  const gap = n.match.startTime - p.end;
  return gap >= -EPS || (n.speakerId !== speakerId && p.end <= matchEnd(n.match)) ? Math.abs(gap) : undefined;
};

export function closestTo<P>(places: readonly P[], span: SpanOf<P>, prev: Neighbour | undefined, next: Neighbour | undefined, speakerId?: string): Around<P> {
  const nearest = (off: (p: P) => number | undefined): { place: P; s: number } | undefined => {
    let best: { place: P; s: number } | undefined;
    for (const place of places) {
      const s = off(place);
      if (s !== undefined && (!best || s < best.s)) best = { place, s };
    }
    return best;
  };
  return {
    before: prev && nearest((p) => sincePrev(span(p), prev, speakerId)),
    after: next && nearest((p) => untilNext(span(p), next, speakerId)),
  };
}

/** s from a place to a line, on whichever side of it: 0 when they touch. */
export const apartFrom = (p: MatchResult, { match }: Neighbour): number => Math.max(0, p.startTime - matchEnd(match), match.startTime - matchEnd(p));

/** The nearest placed line either way in the recording of line `i`; "open" when that one is itself undecided (`past`: go
 *  on past such a one). */
export function neighbourOf(lines: readonly ScriptSegment[], outcomes: Outcomes, i: number, step: 1 | -1, open?: ReadonlySet<ScriptSegment>, past = false): Neighbour | "open" | undefined {
  const ref = routeOf(outcomes.get(lines[i]))?.mediaRefId;
  for (let j = i + step; j >= 0 && j < lines.length; j += step) {
    const o = outcomes.get(lines[j]), route = routeOf(o);
    if (route?.mediaRefId !== ref) continue;
    if (open?.has(lines[j])) {
      if (past) continue;
      return "open";
    }
    const match = matchOf(o);
    if (match) return { match, speakerId: route?.speakerId };
  }
  return undefined;
}

const placesSaid = new WeakMap<readonly AlignmentWord<RefT>[], Map<string, MatchResult[]>>();
/** Every place that says the line word for word. */
const placesOf = (seg: ScriptSegment, route: SpeakerRoute, words: RouteWords): MatchResult[] => {
  const said = words.of(route), text = matchText(seg);
  return getOrMake(getOrMake(placesSaid, said, () => new Map<string, MatchResult[]>()), text, () => exactPlaces(text, said, words.occupied(route)));
};

export function placeByNeighbours(lines: readonly ScriptSegment[], from: Outcomes, words: RouteWords, say: (line: string) => void = console.log): Outcomes {
  const outcomes = new Map(from);
  const open = new Set<ScriptSegment>(); // in several places, not yet decided
  const inexact: number[] = [];
  lines.forEach((seg, i) => {
    const o = outcomes.get(seg), route = routeOf(o);
    if (!o || !route || seg.anchor !== undefined || seg.continuesAsParagraph || lines[i - 1]?.continuesAsParagraph) return;
    const asked = o.kind === "placed" ? o.path !== "gap-bridge" && !o.match.llmSegments : o.kind === "unplaced" && (o.why.kind === "ambiguous" || o.why.kind === "not-found");
    if (!asked) return;
    const n = placesOf(seg, route, words).length;
    if (n > 1) open.add(seg);
    else if (n === 0) inexact.push(i);
  });

  const put = (i: number, to: MatchResult, guess?: readonly number[]) => {
    const seg = lines[i], o = outcomes.get(seg), was = matchOf(o), route = routeOf(o);
    if (!route) return;
    const all = [...new Set([...(guess ?? []), ...((o?.kind === "placed" && o.guess) || [])])].sort((a, b) => a - b);
    const stays = was && Math.abs(was.startTime - to.startTime) < EPS && o?.kind === "placed";
    if (stays && !guess) return;
    outcomes.set(seg, { ...(stays ? o : placedAt(to, "anchor-rescue", route)), ...(all.length ? { guess: all } : {}) });
    if (!stays) say(`   [${guess ? "GUESS]   " : "NEAR]    "}${formatTime(to.startTime)}-${formatTime(matchEnd(to))} ${seg.speaker || "narrator"}: "${seg.text.substring(0, 60)}" (${was ? `was ${formatTime(was.startTime)}` : "was in no one place"})`);
  };
  /** The place closest to the lines around it that are decided, when one is near. `past`: to the nearest decided ones. */
  const closest = (i: number, places: readonly MatchResult[], past = false): { place: MatchResult; s: number } | undefined => {
    const [prev, next] = ([-1, 1] as const).map((step) => neighbourOf(lines, outcomes, i, step, open, past));
    const { before: b, after: a } = closestTo(places, matchSpan, prev === "open" ? undefined : prev, next === "open" ? undefined : next, routeOf(outcomes.get(lines[i]))?.speakerId);
    const to = a && (!b || a.s < b.s) ? a : b;
    return to && to.s <= NEXT_LINE_WINDOW_SECONDS ? to : undefined;
  };

  /** The place closest to the nearest decided lines around it; when none is near, a guess: the place the
   *  matcher gave it, else the nearest however far, on either side; and of a run of takes the last. */
  const nearestOf = (i: number, places: readonly MatchResult[]): { place: MatchResult; s: number; guess?: number[] } => {
    const { anchor } = lines[i], was = matchOf(outcomes.get(lines[i]));
    const near = anchor === undefined ? closest(i, places, true) : undefined;
    if (near) return near;
    const around = ([-1, 1] as const).flatMap((step) => neighbourOf(lines, outcomes, i, step, open, true) ?? []).filter((n) => n !== "open");
    const far = (p: MatchResult) => (anchor !== undefined ? Math.abs(p.startTime - anchor) : Math.min(Infinity, ...around.map((n) => apartFrom(p, n))));
    let at = places.reduce((best, p, k) => (far(p) < far(places[best]) ? k : best), 0);
    const s = far(places[at]);
    const has = was ? places.findIndex((p) => Math.abs(p.startTime - was.startTime) < EPS) : -1;
    if (has >= 0) at = has;
    while (anchor === undefined && wordCount(matchText(lines[i])) >= REPEAT_MIN_WORDS && at + 1 < places.length && places[at + 1].startTime - matchEnd(places[at]) <= REPEAT_WINDOW_SECONDS) at++;
    return { place: places[at], s, guess: places.map((p) => p.startTime) };
  };

  while (open.size) {
    let first: { i: number; place: MatchResult; s: number } | undefined;
    lines.forEach((seg, i) => {
      const route = open.has(seg) ? routeOf(outcomes.get(seg)) : undefined;
      const to = route && closest(i, placesOf(seg, route, words));
      if (to && (!first || to.s < first.s)) first = { i, ...to };
    });
    if (first) {
      put(first.i, first.place);
      open.delete(lines[first.i]);
      continue;
    }
    // none is beside a decided line that is near it: the least far of them is next, for the others to go by
    const guesses = lines.flatMap((seg, i) => {
      const route = open.has(seg) ? routeOf(outcomes.get(seg)) : undefined;
      return route ? [{ i, ...nearestOf(i, placesOf(seg, route, words)) }] : [];
    });
    const { i, place, guess } = guesses.reduce((a, b) => (b.s < a.s ? b : a));
    put(i, place, guess);
    open.delete(lines[i]);
  }

  // Not word for word on the tape: chosen only between places near its neighbours. One such place, with
  // none as good further off, the matcher has found already.
  for (const i of inexact) {
    const seg = lines[i], route = routeOf(outcomes.get(seg)), text = matchText(seg);
    if (!route || wordCount(text) < PLACE_MIN_WORDS) continue;
    const [prev, next] = ([-1, 1] as const).map((step) => neighbourOf(lines, outcomes, i, step));
    const beside = words.of(route).filter((w) =>
      (prev && prev !== "open" && w.startTime >= matchEnd(prev.match) - EPS && w.startTime < matchEnd(prev.match) + NEXT_LINE_WINDOW_SECONDS) ||
      (next && next !== "open" && w.startTime >= next.match.startTime - NEXT_LINE_WINDOW_SECONDS && w.endTime <= next.match.startTime + EPS));
    const places = beside.length ? allPlaces(text, beside, words.occupied(route)) : [];
    const to = places.length > 1 ? closest(i, places) : undefined;
    if (to) put(i, to.place);
  }

  // What the matcher found in several places and nothing above has put in one: words said nearly so, a
  // piece of a ` ... ` line, a `{@t}` near none of them.
  lines.forEach((seg, i) => {
    const o = outcomes.get(seg);
    if (o?.kind !== "unplaced" || o.why.kind !== "ambiguous" || !o.route) return;
    const exact = placesOf(seg, o.route, words);
    const places = exact.length ? exact : [...allPlaces(matchText(seg), words.of(o.route), words.occupied(o.route))].sort((a, b) => a.startTime - b.startTime);
    if (!places.length) return;
    const { place, guess } = nearestOf(i, places);
    put(i, place, guess);
  });
  return outcomes;
}

/** A line in one of its places, with no line around it that says which. */
export interface Guess {
  /** s: the place it has, and the others */
  at: number;
  others: number[];
}
export function guessOf(o: LineOutcome | undefined): Guess | undefined {
  if (o?.kind !== "placed" || !o.guess || o.guess.length < 2) return undefined;
  const at = o.found.startTime as number;
  return { at, others: o.guess.filter((t) => Math.abs(t - at) >= EPS) };
}

/** Of the other places, how many are written out. */
const NAMED = 8;
/** What every command says of a guess, after the line's name and words. */
export const describeGuess = ({ at, others }: Guess): string =>
  `is played from ${formatTimeHundredths(at)}, one of ${others.length + 1} places that say it, with no line around it and no {@t} near enough to tell which (also at ${others.slice(0, NAMED).map(formatTimeHundredths).join(", ")}${others.length > NAMED ? ", …" : ""}). A {@t} chooses another`;

/** The list at the end of a build. Empty when nothing was guessed. */
export function guessLines(lines: readonly ScriptSegment[], outcomes: Outcomes): string[] {
  const out = lines.flatMap((seg) => {
    const g = guessOf(outcomes.get(seg));
    return g ? [`  ${seg.speaker ?? "narrator"}: "${seg.text.length > 90 ? `${seg.text.slice(0, 90)}…` : seg.text}" ${describeGuess(g)}`] : [];
  });
  return out.length ? [`${out.length} line(s) with no place near the lines around them:`, ...out] : [];
}
