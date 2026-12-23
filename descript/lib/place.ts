/**
 * place.ts — a place in an episode, and where a timeline plays it.
 *
 * A PLACE is a stretch of one or more recordings. A recording never changes, so no edit moves a place.
 * A time on a sequence or a composition is only where a place is heard in one version of the document:
 * it is worked out from that version's clocks when it is wanted, and not stored.
 *
 * It is a stretch per TRACK, because a finding about the mix ("these two overlap") is a moment both
 * microphones recorded. The tracks are named as `sceneClocks` names them. A recording's own id would not
 * do: that is what the stored rows hold, and what the ignores are matched by.
 *
 * CLOCKS say what a timeline plays of each track: `sequencesOf(project).clocks(sequence)` a sequence's
 * (lib/audio/sequence-of.ts), `compClocks(project, comp)` a composition's (lib/audio/track-clock.ts). Every
 * function here takes either. The laws are in test/place-laws.test.ts, the facts in docs/places-and-addresses.md.
 */
import { between, earlier, later, plus, type CompT, type SeqT, type TrackT } from "./clock-types.js";
import { joined, nearestPlayed, outEnd, srcOf, toOutputSpans, type Seg, type Stretch } from "./coordinate-clock.js";
import type { TrackName } from "./id-types.js";

/** Track name → the stretch of that track's recording. */
export type Place = Record<TrackName, [TrackT, TrackT]>;
/** What a timeline plays of each track, by track name. */
export type Clocks<Out extends SeqT | CompT> = ReadonlyMap<TrackName, readonly Seg<Out, TrackT>[]>;
declare const oneTimeline: unique symbol;
/** The clocks of ONE timeline: a sequence with no other's tracks, or a composition. `sceneClocks` is every
 *  sequence's at once. A place can be looked up there, since it names its tracks; a time cannot, since at
 *  the same seconds each sequence plays other tape. */
export type OneTimeline<Out extends SeqT | CompT> = Clocks<Out> & { readonly [oneTimeline]: true };
/** Claim clocks are one timeline's. */
export const asOneTimeline = <Out extends SeqT | CompT>(clocks: Clocks<Out>): OneTimeline<Out> => clocks as OneTimeline<Out>;

/** A place's tracks and stretches (`Object.entries` would widen the names to strings). */
export const placeEntries = (p: Place): [TrackName, [TrackT, TrackT]][] => Object.entries(p) as [TrackName, [TrackT, TrackT]][];

/** The one stretch a place is called by, where a key or an id wants one: its first track by name, so the
 *  answer does not turn on which track was listed first. */
export const namedBy = (p: Place): [TrackName, [TrackT, TrackT]] | undefined => placeEntries(p).sort(([a], [b]) => (a < b ? -1 : 1))[0];

/** s — how far two stretches' ends may differ and be one place: above what a detector's sample grid (0.02 s
 *  a step) moves a span it finds again, far below the 0.25 s that separates two findings. */
export const MATCH_EPS = 0.045;
export const near = (a: number, b: number): boolean => Math.abs(a - b) <= MATCH_EPS;

/** The stretches of two places on each track both know. */
export const shared = (a: Place | undefined, b: Place | undefined): [Place[TrackName], Place[TrackName]][] =>
  a && b ? placeEntries(a).flatMap(([name, at]): [Place[TrackName], Place[TrackName]][] => (b[name] ? [[at, b[name]]] : [])) : [];

/** Whether two places are one: the same stretch of any track both know. Two that share no track are not
 *  (the interview and the narration, at the same seconds). Undefined when either is not known. */
export function samePlace(a: Place | undefined, b: Place | undefined): boolean | undefined {
  return a && b ? shared(a, b).some(([p, q]) => near(p[0], q[0]) && near(p[1], q[1])) : undefined;
}

/** s — an end is looked up this far inside the stretch: it can sit exactly on a clip's edge, and the
 *  instant there is the next clip's. */
const INSIDE = 0.002;

/** LOCATE: the place a timeline plays from `t0` to `t1`: on each track, from the first instant heard in it
 *  to the last. An end inside a silence is drawn in to what plays next to it (a spread puts its silence
 *  right at a tight turn, and a finding there with no place has only a time that the next spread moves).
 *  Undefined when no track plays in it. */
export function placeAt<Out extends SeqT | CompT>(clocks: OneTimeline<Out>, t0: Out, t1: Out): Place | undefined {
  const mid = between(t0, t1);
  const lo = earlier(plus(t0, INSIDE), mid), hi = later(plus(t1, -INSIDE), mid);
  const out: Place = {};
  let any = false;
  for (const [name, segs] of clocks) {
    let first: { out: Out; t: TrackT } | undefined, last: { out: Out; t: TrackT } | undefined;
    for (const g of segs) {
      const a = later<Out>(lo, g.outStart), b = earlier<Out>(hi, outEnd(g));
      if (b < a) continue; // this stretch of the track does not play inside the span
      if (!first || a < first.out) first = { out: a, t: srcOf(g, a) };
      if (!last || b > last.out) last = { out: b, t: srcOf(g, b) };
    }
    if (!first || !last || last.t <= first.t) continue;
    out[name] = [first.t, last.t];
    any = true;
  }
  return any ? out : undefined;
}

/** PROJECT: every stretch of a timeline that plays some of a place, in time order. None when all of it was
 *  cut or struck; several when something now stands inside it, or when it is played again. */
export const heard = <Out extends SeqT | CompT>(clocks: Clocks<Out>, place: Place): Stretch<Out>[] =>
  joined(placeEntries(place).flatMap(([name, [a, b]]) => toOutputSpans(clocks.get(name) ?? [], a, b)));

/** s — a place that is not heard is shown at what plays this near it. Further off is somewhere else. */
const NEARBY = 3;

/** Where to take a listener who asks for a place: the first stretch that plays it, or, when it was
 *  silenced or cut, the edge of what is left next to it. Null when nothing near it plays. */
export function goTo<Out extends SeqT | CompT>(clocks: Clocks<Out>, place: Place | undefined): Stretch<Out> | null {
  if (!place) return null;
  // track by track, as recorded: a row stored before a finding knew its sequence can name a
  // track of another one, whose tape at those seconds has nothing to do with it
  for (const [name, at] of placeEntries(place)) {
    const [first] = heard(clocks, { [name]: at });
    if (first) return first;
  }
  let best: { at: Out; off: number } | null = null;
  for (const [name, [a, b]] of placeEntries(place)) {
    const n = nearestPlayed(clocks.get(name) ?? [], a, b);
    if (n && n.off <= NEARBY && (!best || n.off < best.off)) best = n;
  }
  return best && { start: best.at, end: best.at };
}
