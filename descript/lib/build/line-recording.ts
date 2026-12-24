/**
 * line-recording.ts — which recording each draft line is looked for in, when a speaker is in several.
 *
 * A speaker may be in two sequences: an interview, and a script read later. Their label says who, not
 * where, so their line may be a cut of either. It is asked what every line is asked (near-lines.ts),
 * over the recordings together:
 *
 *   1. Said in one of them only (all its ` ... ` pieces, or the most of them): that one.
 *   2. With a `{@t}`: the one with a place nearest that time. A time names no recording, so two places at
 *      the same time in two recordings are a tie, which is said.
 *   3. Said in several: the one with the place closest to the lines around it. The lines around are the
 *      nearest ones in the same recording, whoever speaks. The closest line of the draft is settled
 *      first, and is then a line around the rest.
 *   4. No line around it says: the place nearest them on either side, else the recording of the line before
 *      it, of those it is in, else the first. That is a guess, and is said as one (near-lines.ts).
 *
 * In: the draft's segments, each speaker's routes, their words. Out: a route per line. The place in it
 * is not decided here. A build whose speakers have one recording each does none of this.
 */

import { matchEnd, type MatchResult, type SpeakerRoute } from "../types.js";
import { speakerKey, type ScriptSegment } from "../script.js";
import { formatTime } from "../utils.js";
import { must } from "../maps.js";
import { matchText } from "./draft-model.js";
import { apartFrom, closestTo, matchSpan, wordCount, type Neighbour } from "./near-lines.js";
import { NEXT_LINE_WINDOW_SECONDS } from "./match-quote.js";
import { allPlaces, exactPlaces, PLACE_MIN_WORDS } from "./near-verbatim.js";
import type { RouteWords } from "./route-words.js";

/** By `speakerKey`: the recordings a speaker's lines are looked for in, never empty. */
export type SpeakerRoutes = ReadonlyMap<string, readonly SpeakerRoute[]>;

/** s — two places this near one `{@t}` are both the one it names. */
const SAME_TIME = 0.02;

interface Candidate { route: SpeakerRoute; places: readonly MatchResult[] }
/** A line of the draft: its pieces, and where its first one could be. */
interface Line { pieces: ScriptSegment[]; candidates: Candidate[]; at?: { route: SpeakerRoute; match: MatchResult }; guess?: readonly number[] }

export function recordingOfLines(segments: readonly ScriptSegment[], routes: SpeakerRoutes, words: RouteWords, say: (line: string) => void): (seg: ScriptSegment) => { route?: SpeakerRoute; guess?: readonly number[] } {
  if (![...routes.values()].some((r) => r.length > 1)) return (seg) => ({ route: routes.get(speakerKey(seg))?.[0] });

  const lines: Line[] = [];
  let last: ScriptSegment | undefined;
  for (const seg of segments) {
    if (seg.type !== "speech") { last = undefined; continue; }
    if (last?.continuesAsParagraph) lines[lines.length - 1].pieces.push(seg);
    else lines.push({ pieces: [seg], candidates: [] });
    last = seg;
  }
  for (const l of lines) l.candidates = candidatesOf(l.pieces, routes.get(speakerKey(l.pieces[0])) ?? [], words);

  for (const l of lines) {
    const { anchor } = l.pieces[0];
    const placed = l.candidates.flatMap(({ route, places }) => places.map((match) => ({ route, match })));
    if (anchor === undefined) {
      if (placed.length === 1) [l.at] = placed;
      continue;
    }
    const off = (p: (typeof placed)[number]) => Math.abs(p.match.startTime - anchor);
    const [near, next] = [...placed].sort((a, b) => off(a) - off(b));
    if (near) l.at = near;
    const tie = next && next.route !== near.route && off(next) - off(near) < SAME_TIME;
    if (tie) say(`   [TIE]     ${nameOf(l)} is said at ${formatTime(near.match.startTime)} in two of its speaker's recordings, and its {@t} names either: "${near.route.sequenceName}" is taken`);
  }

  /** The nearest line either way that is in `ref`; undefined when that one may be, and is not settled (`past`: go on past it). */
  const around = (i: number, step: 1 | -1, ref: string, past = false): Neighbour | undefined => {
    for (let j = i + step; j >= 0 && j < lines.length; j += step) {
      const { at, candidates } = lines[j];
      if (at?.route.mediaRefId === ref) return { match: at.match, speakerId: at.route.speakerId };
      if (!past && !at && candidates.some((c) => c.places.length && c.route.mediaRefId === ref)) return undefined;
    }
    return undefined;
  };
  const open = new Set(lines.flatMap((l, i) => (!l.at && l.candidates.some((c) => c.places.length) ? [i] : [])));
  while (open.size) {
    let first: { i: number; s: number; at: NonNullable<Line["at"]> } | undefined;
    for (const i of open) {
      for (const { route, places } of lines[i].candidates) {
        const { before, after } = closestTo(places, matchSpan, around(i, -1, route.mediaRefId), around(i, 1, route.mediaRefId), route.speakerId);
        for (const n of [before, after]) if (n && (!first || n.s < first.s)) first = { i, s: n.s, at: { route, match: n.place } };
      }
    }
    if (!first || first.s > NEXT_LINE_WINDOW_SECONDS) {
      // no line around says: the least far of them is guessed, and one beside nothing goes on from the line before
      let nearest: typeof first;
      for (const i of open) for (const { route, places } of lines[i].candidates) for (const match of places) for (const step of [-1, 1] as const) {
        const n = around(i, step, route.mediaRefId, true), s = n ? apartFrom(match, n) : Infinity;
        if (!nearest || s < nearest.s) nearest = { i, s, at: { route, match } };
      }
      const { i } = must(nearest, "an open line");
      if (nearest?.s === Infinity) {
        const refs = lines.slice(0, i).reverse().flatMap((l) => (l.at ? [l.at.route.mediaRefId] : []));
        const said = lines[i].candidates.filter((c) => c.places.length);
        const to = refs.flatMap((ref) => said.find((c) => c.route.mediaRefId === ref) ?? []).at(0) ?? said[0];
        nearest = { i, s: 0, at: { route: to.route, match: to.places[0] } };
      }
      first = must(nearest, "an open line");
      lines[i].guess = lines[i].candidates.flatMap((c) => c.places.map((p) => p.startTime as number));
    }
    lines[first.i].at = first.at;
    open.delete(first.i);
  }

  const out = new Map(lines.flatMap(({ pieces, at, guess, candidates }) => pieces.map((seg, k) => [seg, { route: at?.route ?? candidates.at(0)?.route, ...(k === 0 && guess ? { guess } : {}) }] as const)));
  return (seg) => out.get(seg) ?? {};
}

const nameOf = ({ pieces: [seg] }: Line): string => `${seg.speaker ?? "narrator"}: "${seg.text.substring(0, 60)}"`;

/** The recordings that say the most of the line's pieces, word for word if any does, and where its first
 *  piece that is there is. All of them, with no place, when none says it. */
function candidatesOf(pieces: readonly ScriptSegment[], routes: readonly SpeakerRoute[], words: RouteWords): Candidate[] {
  for (const search of [exactPlaces, nearly]) {
    const found = routes.map((route) => ({ route, by: pieces.map((p) => search(matchText(p), words.of(route), words.occupied(route))) }));
    const says = (by: readonly (readonly MatchResult[])[]) => by.filter((places) => places.length).length;
    const most = Math.max(0, ...found.map((f) => says(f.by)));
    if (most > 0) return found.filter((f) => says(f.by) === most).map(({ route, by }) => ({ route, places: must(by.find((p) => p.length), "places") }));
  }
  return routes.map((route) => ({ route, places: [] }));
}

const nearly: typeof exactPlaces = (text, words, occupied) => (wordCount(text) < PLACE_MIN_WORDS ? [] : [...allPlaces(text, words, must(occupied, "occupied"))].sort((a, b) => a.startTime - b.startTime || matchEnd(a) - matchEnd(b)));
