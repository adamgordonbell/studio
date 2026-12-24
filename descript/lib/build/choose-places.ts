/**
 * choose-places.ts — which place on the tape every line of a draft means. The one place where that is decided.
 *
 * In: each line's copies, the places that say it (find-copies.ts), and the time its `{@t}` names. Out:
 * one of them for each line, and why. The whole draft is decided at once: of every way to give each
 * line one of its copies, the one that costs least, where
 *
 *   going from a line to the next one costs the square root of the time between them, up to a minute,
 *   which costs 1; anything further, and going back, costs 1 as well.
 *
 * So a line is where the lines around it are, a row of short lines follows on, and a line in one place
 * tells the lines on both sides of it. Three things beside:
 *
 * - The root, not the time itself: a line that runs on from one neighbour is better placed than one half
 *   way between the two, which the same total of seconds would not say.
 * - A line far from the lines on both sides is passed over (`PASSED_OVER`), and they are then each
 *   other's neighbours. One line from elsewhere says nothing of the lines around it.
 * - A copy that is not word for word costs `LOOSE` more: it is taken beside a neighbour, not at a distance.
 *
 * Of a run of takes, a line said again within `RETAKE_SECONDS`, the last is the good one.
 *
 * Neighbours are lines of the same recording, whoever speaks; a time says nothing in another one. The
 * pieces of a ` ... ` line are lines like any other, but for being in one recording.
 *
 * Pure. Knows nothing of words, drafts or projects.
 */

/** A place that says a line. */
export interface Copy {
  /** The recording it is in. */
  ref: string;
  /** s, from its first word to its last. */
  start: number;
  end: number;
  /** Not word for word the line. */
  loose?: boolean;
  /** Says too little to be found by itself: it counts beside a neighbour, and is no place of the line otherwise. */
  onlyNear?: boolean;
}

export interface Asked<C extends Copy> {
  /** Every place that says it, in time order within a recording. */
  copies: readonly C[];
  who?: string;
  /** s: the time its `{@t}` names. */
  pin?: number;
  /** It goes on from the line before, in the recording of that one (a later piece of a ` ... ` line). */
  follows?: boolean;
  /** How many words it has: with fewer than `RETAKE_WORDS` it is said again for other reasons ("yeah", "I mean"). */
  words?: number;
}

/**
 * - `only`: said in one place.
 * - `pin`: the one nearest its `{@t}`.
 * - `near`: within a minute of a line around it.
 * - `tie`: said again at once, and the lines around do not say it is the last take: the last of them.
 * - `nothing-near`: said in several places, and neither a line around it nor its `{@t}` is near one.
 * - `none`: said nowhere.
 */
export type Why = "only" | "pin" | "near" | "tie" | "nothing-near" | "none";

export interface Chosen<C extends Copy> {
  place?: C;
  why: Why;
  /** The copies it was not given. */
  others: C[];
  /** Of a `tie`: its takes, first to last. */
  run?: C[];
}

/** s — a line this near another one was said with it. Past it, how far says nothing. */
export const NEAR_SECONDS = 60;
/** s — a `{@t}` this near a copy names it. */
export const PIN_SECONDS = 120;
/** s — from the end of one take to the start of the next, in one run. */
export const RETAKE_SECONDS = 6;
/** A shorter line said again at once is no retake. */
const RETAKE_WORDS = 3;
/** The cost of leaving a line out of the row: a little less than going there and back. */
const PASSED_OVER = 1.9;
/** What a copy that is not word for word costs more: as much as going anywhere. */
const LOOSE = 1;
/** s — times this close are the same time. */
const EPS = 0.05;

type Said = { place: Copy; who?: string };

/** s from the end of `a` to the start of `b`; undefined when `b` is before it. Another speaker's line may still be going on. */
function secondsOn(a: Said, b: Said): number | undefined {
  const gap = b.place.start - a.place.end;
  const under = a.who !== b.who && (b.place.start >= a.place.start || a.place.end <= b.place.end);
  return gap >= -EPS || under ? Math.abs(gap) : undefined;
}
const jump = (a: Said, b: Said): number => Math.sqrt(Math.min(secondsOn(a, b) ?? Infinity, NEAR_SECONDS) / NEAR_SECONDS);

/** One way to place the lines so far: the last line of the row in each recording, and how it got there. */
interface Way {
  cost: number;
  last: ReadonlyMap<string, Said>;
  /** The recording this draft line is in, for the pieces that go on from it; undefined before one is placed. */
  on?: string;
  from?: Way;
  /** The copy the last line asked about has in the row; undefined when it was passed over. */
  copy?: number;
}

/** The cheapest row of lines: each one's copy in it, undefined for a line passed over. */
function cheapestRow<C extends Copy>(lines: readonly Asked<C>[], asked: readonly (readonly C[])[]): (C | undefined)[] {
  let ways: Way[] = [{ cost: 0, last: new Map() }];
  const recordings = new Set(asked.flatMap((copies) => copies.map((c) => c.ref))).size;
  /** What tells two ways apart for the lines to come, once both have this line at the same copy. */
  const elsewhere = (w: Way, ref: string): string =>
    recordings === 1 ? "" : [...w.last].filter(([r]) => r !== ref).map(([r, s]) => `${r} ${s.place.start}`).sort().join("|");
  lines.forEach(({ who, follows }, i) => {
    const on = (w: Way) => (follows ? w.on : undefined);
    const next: Way[] = ways.map((w) => ({ cost: w.cost + (asked[i].length ? PASSED_OVER : 0), last: w.last, on: on(w), from: w }));
    asked[i].forEach((place, copy) => {
      const said = { place, who };
      const best = new Map<string, Way>();
      for (const w of ways) {
        const was = on(w), at = w.last.get(place.ref);
        if (was !== undefined && was !== place.ref) continue;
        const cost = w.cost + (at ? jump(at, said) : 1) + (place.loose ? LOOSE : 0);
        const key = elsewhere(w, place.ref), had = best.get(key);
        if (!had || cost < had.cost) best.set(key, { cost, last: w.last, on: place.ref, from: w, copy });
      }
      for (const w of best.values()) next.push({ ...w, last: new Map(w.last).set(place.ref, said) });
    });
    // a jump costs 1 at most, so a way that is behind by more than one in each recording never catches up
    const least = next.reduce((m, w) => Math.min(m, w.cost), Infinity);
    ways = next.filter((w) => w.cost <= least + recordings);
  });
  const row: (C | undefined)[] = [];
  let way: Way | undefined = ways.reduce((a, b) => (b.cost < a.cost ? b : a));
  for (let i = lines.length - 1; i >= 0; i--) {
    row[i] = way?.copy === undefined ? undefined : asked[i][way.copy];
    way = way?.from;
  }
  return row;
}

export function choosePlaces<C extends Copy>(lines: readonly Asked<C>[]): Chosen<C>[] {
  const least = (copies: readonly C[], far: (c: C) => number): C => copies.reduce((a, b) => (far(b) < far(a) ? b : a));
  /** By line: the copy its `{@t}` names. With none near it, the nearest, unless there is no choice. */
  const pinned = lines.map(({ copies, pin }): { place: C; near: boolean } | undefined => {
    if (pin === undefined) return undefined;
    const off = (c: C) => Math.abs(c.start - pin);
    const near = copies.filter((c) => off(c) <= PIN_SECONDS), alone = copies.filter((c) => !c.onlyNear);
    if (near.length) return { place: least(near, off), near: true };
    return alone.length > 1 ? { place: least(alone, off), near: false } : undefined;
  });
  const row = cheapestRow(lines, lines.map(({ copies }, i) => { const p = pinned[i]; return p ? [p.place] : copies; }));

  /** The nearest line of the row either way in a recording. */
  const around = (i: number, ref: string): { before?: Said; after?: Said } => {
    const to = (step: 1 | -1): Said | undefined => {
      for (let j = i + step; j >= 0 && j < lines.length; j += step) {
        const place = row[j];
        if (place?.ref === ref) return { place, who: lines[j].who };
      }
      return undefined;
    };
    return { before: to(-1), after: to(1) };
  };
  /** The recording another piece of the same draft line is in. */
  const lineRef = (i: number): string | undefined => {
    for (let j = i; lines[j].follows && j > 0; j--) if (row[j - 1]) return row[j - 1]?.ref;
    for (let j = i + 1; lines[j]?.follows; j++) if (row[j]) return row[j]?.ref;
    return undefined;
  };

  const chosen = lines.map(({ copies, who }, i): Chosen<C> => {
    const given = (place: C, why: Why): Chosen<C> => ({ place, why, others: copies.filter((c) => c !== place && !c.onlyNear) });
    const pin = pinned[i];
    if (pin) return given(pin.place, pin.near ? "pin" : "nothing-near");
    const ref = lineRef(i);
    const alone = copies.filter((c) => !c.onlyNear && (ref === undefined || c.ref === ref));
    const exact = alone.filter((c) => !c.loose);
    const place = row[i];
    if (place) {
      if (alone.length === 1 && copies.length === 1) return given(place, "only");
      const { before, after } = around(i, place.ref);
      const s = [before && secondsOn(before, { place, who }), after && secondsOn({ place, who }, after)];
      if (s.some((x) => x !== undefined && x <= NEAR_SECONDS)) return given(place, "near");
    }
    if (!alone.length) return { why: "none", others: [] };
    const from = exact.length ? exact : alone;
    if (from.length === 1) return given(from[0], "only");
    // no line around it says: the nearest on either side, else in the recording of the lines before it
    const apart = (c: C): number => {
      const { before, after } = around(i, c.ref);
      return Math.min(...[before, after].map((n) => (n ? Math.max(0, c.start - n.place.end, n.place.start - c.end) : Infinity)));
    };
    const nearest = least(from, apart);
    if (apart(nearest) < Infinity) return given(nearest, "nothing-near");
    const last = row.slice(0, i).reverse().find((r) => r && from.some((c) => c.ref === r.ref));
    return given(from.find((c) => c.ref === last?.ref) ?? nearest, "nothing-near");
  });

  // said again at once: the takes on both sides of the place a line was given
  return chosen.map((c, i): Chosen<C> => {
    const { copies, who, words = 0, follows } = lines[i], { place } = c;
    // only of a line's first piece: a `{@t}`, which says which take, names no other
    if (!place || follows || words < RETAKE_WORDS || (c.why !== "near" && c.why !== "nothing-near") || pinned[i]) return c;
    const { before, after } = around(i, place.ref);
    // a take on the far side of a line around it is not this line's, nor is one another line of the speaker has
    const from = before && before.place.start < place.start ? before.place.start : -Infinity;
    const to = after && after.place.start > place.start ? after.place.start : Infinity;
    const taken = (t: C) => chosen.some((o, j) => j !== i && o.place?.ref === t.ref && lines[j].who === who && o.place.start < t.end - EPS && o.place.end > t.start + EPS);
    const takes = copies.filter((t) => t === place || (!t.onlyNear && t.ref === place.ref && t.start > from && t.start < to && !taken(t))).sort((a, b) => a.start - b.start);
    const atOnce = (k: number) => k > 0 && k < takes.length && takes[k].start - takes[k - 1].end <= RETAKE_SECONDS;
    let first = takes.indexOf(place), end = first + 1;
    while (atOnce(first)) first--;
    while (atOnce(end)) end++;
    const run = takes.slice(first, end);
    if (run.length === 1) return c;
    const last = run[run.length - 1];
    const others = [place, ...c.others].filter((o) => o !== last).sort((a, b) => a.start - b.start);
    if (c.why === "nothing-near") return run.length === 1 + others.length ? { place: last, why: "tie", others, run } : { place: last, why: c.why, others };
    // the last take beside a line around, and no other take beside one: that is the take
    const beside = (n: Said | undefined, far: (t: C, n: Said) => number | undefined): C[] => {
      const s = (t: C) => (n && far(t, n)) ?? Infinity, t = least(run, s);
      return s(t) <= RETAKE_SECONDS ? [t] : [];
    };
    const told = new Set([...beside(before, (t, n) => secondsOn(n, { place: t, who })), ...beside(after, (t, n) => secondsOn({ place: t, who }, n))]);
    return told.size === 1 && told.has(last) ? c : { place: last, why: "tie", others, run };
  });
}
