/**
 * near-lines.ts — a line whose words are on the tape in several places goes where the lines around it are.
 *
 * A draft is matched line by line, and a short line ("Yeah.") says nothing of where it is; but it is
 * part of a stretch of several lines that were said one after another. So such a line, with no
 * `{@t}`, means the place CLOSEST ON THE TAPE TO THE LINES AROUND IT. How far a place is: the seconds
 * from the end of the line before it to its start, or from its end to the start of the line after it,
 * whichever is less; it is after the one and before the other. A place further than
 * `NEXT_LINE_WINDOW_SECONDS` from both is not near them, and is not chosen: the line keeps what the
 * matcher made of it, which for words in several places is `ambiguous`.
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
import { formatTime } from "../utils.js";
import { getOrMake } from "../maps.js";
import { matchText } from "./draft-model.js";
import { matchOf, placedAt, routeOf, type Outcomes } from "./line-outcome.js";
import { NEXT_LINE_WINDOW_SECONDS } from "./match-quote.js";
import { allPlaces, exactPlaces, PLACE_MIN_WORDS } from "./near-verbatim.js";
import type { RouteWords } from "./route-words.js";

const EPS = 0.05;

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

/** The nearest placed line either way in the recording of line `i`; "open" when that one is itself undecided. */
export function neighbourOf(lines: readonly ScriptSegment[], outcomes: Outcomes, i: number, step: 1 | -1, open?: ReadonlySet<ScriptSegment>): Neighbour | "open" | undefined {
  const ref = routeOf(outcomes.get(lines[i]))?.mediaRefId;
  for (let j = i + step; j >= 0 && j < lines.length; j += step) {
    const o = outcomes.get(lines[j]), route = routeOf(o);
    if (route?.mediaRefId !== ref) continue;
    if (open?.has(lines[j])) return "open";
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

  const put = (i: number, to: MatchResult) => {
    const seg = lines[i], o = outcomes.get(seg), was = matchOf(o), route = routeOf(o);
    if (!route || (was && Math.abs(was.startTime - to.startTime) < EPS)) return;
    outcomes.set(seg, placedAt(to, "anchor-rescue", route));
    say(`   [NEAR]    ${formatTime(to.startTime)}-${formatTime(matchEnd(to))} ${seg.speaker || "narrator"}: "${seg.text.substring(0, 60)}" (${was ? `was ${formatTime(was.startTime)}` : "was in no one place"})`);
  };
  /** The place closest to the lines around it that are decided, when one is near. */
  const closest = (i: number, places: readonly MatchResult[]): { place: MatchResult; s: number } | undefined => {
    const [prev, next] = ([-1, 1] as const).map((step) => neighbourOf(lines, outcomes, i, step, open));
    const { before: b, after: a } = closestTo(places, matchSpan, prev === "open" ? undefined : prev, next === "open" ? undefined : next, routeOf(outcomes.get(lines[i]))?.speakerId);
    const to = a && (!b || a.s < b.s) ? a : b;
    return to && to.s <= NEXT_LINE_WINDOW_SECONDS ? to : undefined;
  };

  while (open.size) {
    let first: { i: number; place: MatchResult; s: number } | undefined;
    lines.forEach((seg, i) => {
      const route = open.has(seg) ? routeOf(outcomes.get(seg)) : undefined;
      const to = route && closest(i, placesOf(seg, route, words));
      if (to && (!first || to.s < first.s)) first = { i, ...to };
    });
    // none is near a decided line: the first of them stays as it is, for the others to go by
    const i = first?.i ?? lines.findIndex((seg) => open.has(seg));
    if (first) put(i, first.place);
    open.delete(lines[i]);
  }

  // Not word for word on the tape: chosen only between places near its neighbours. One such place, with
  // none as good further off, the matcher has found already.
  for (const i of inexact) {
    const seg = lines[i], route = routeOf(outcomes.get(seg)), text = matchText(seg);
    if (!route || text.split(/\s+/).filter(Boolean).length < PLACE_MIN_WORDS) continue;
    const [prev, next] = ([-1, 1] as const).map((step) => neighbourOf(lines, outcomes, i, step));
    const beside = words.of(route).filter((w) =>
      (prev && prev !== "open" && w.startTime >= matchEnd(prev.match) - EPS && w.startTime < matchEnd(prev.match) + NEXT_LINE_WINDOW_SECONDS) ||
      (next && next !== "open" && w.startTime >= next.match.startTime - NEXT_LINE_WINDOW_SECONDS && w.endTime <= next.match.startTime + EPS));
    const places = beside.length ? allPlaces(text, beside, words.occupied(route)) : [];
    const to = places.length > 1 ? closest(i, places) : undefined;
    if (to) put(i, to.place);
  }
  return outcomes;
}
