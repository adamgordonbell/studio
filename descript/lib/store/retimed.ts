/**
 * retimed.ts — how an edit moved a sequence's time: for each instant of the sequence before a batch,
 * how much later what played then plays now.
 *
 *   in      each track's clips before the batch and after it
 *   out     the shift at an instant, and the stretches the tracks do not agree on
 *   not     words: partial-rebuild.ts moves those by it
 *
 * A spread puts the same silence into both tracks, at two places. Before the first nothing moved and
 * after the second everything moved by as much, so the speakers stand to each other as they did; only
 * between the two do the tracks move by different amounts. A cut in one track alone moves the rest of that track
 * against the other, and the tracks disagree from there to the end.
 */
import { AT_EDGE, outOf, trackSegs, type TrackSeg } from "../coordinate-clock.js";
import type { TrackTau } from "../types.js";

/** From `from` to `to` on the old clock, everything heard moved by between `lo` and `hi`. */
interface Stretch { from: number; to: number; lo: number; hi: number }

export interface Retiming {
  /** how much later what a track played at `t` (old clock) plays now */
  ofTrack: (track: number, t: number) => number;
  /** the same for all of them; undefined where they do not agree */
  ofAll: (t: number) => number | undefined;
  /** where the tracks moved against each other, on the new clock */
  disputed: [number, number][];
}

/** What a track played before and still plays, with how far each piece moved. A piece at another
 *  speed moved by two amounts, one at each end. */
function moves(before: TrackSeg[], after: TrackSeg[]): Stretch[] {
  const now = [...after].sort((a, b) => a.srcStart - b.srcStart);
  const out: Stretch[] = [];
  for (const was of before) {
    for (const is of now) {
      if (is.srcStart >= was.srcEnd) break;
      const from = is.srcStart > was.srcStart ? is.srcStart : was.srcStart, to = is.srcEnd < was.srcEnd ? is.srcEnd : was.srcEnd;
      if (is.refId !== was.refId || to <= from) continue;
      const by = [outOf(is, from) - outOf(was, from), outOf(is, to) - outOf(was, to)];
      out.push({ from: outOf(was, from), to: outOf(was, to), lo: Math.min(...by), hi: Math.max(...by) });
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/** The shift at `t`: that of the stretch holding it, else of the last one before it, else of the first. */
function shiftIn(stretches: readonly Stretch[]): (t: number) => Pick<Stretch, "lo" | "hi"> {
  return (t) => {
    let lo = 0, hi = stretches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (stretches[mid].from <= t) lo = mid + 1;
      else hi = mid;
    }
    return stretches[lo - 1] ?? stretches[0] ?? { lo: 0, hi: 0 };
  };
}

/** The tracks' moves laid over each other: between two neighbouring edges, the least and the most any moved. */
function overlaid(tracks: readonly Stretch[][]): Stretch[] {
  const all = tracks.flat().sort((a, b) => a.from - b.from);
  const edges = [...new Set(all.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b);
  const out: Stretch[] = [];
  let open: Stretch[] = [], next = 0;
  for (let i = 0; i + 1 < edges.length; i++) {
    const [from, to] = [edges[i], edges[i + 1]];
    while (next < all.length && all[next].from <= from) open.push(all[next++]);
    open = open.filter((s) => s.to >= to);
    if (open.length > 0) out.push({ from, to, lo: Math.min(...open.map((s) => s.lo)), hi: Math.max(...open.map((s) => s.hi)) });
  }
  return out;
}

/** How a batch moved a sequence's time, or undefined when what still plays plays where it did. */
export function retimingOf(before: readonly TrackTau[][], after: readonly TrackTau[][]): Retiming | undefined {
  const tracks = before.map((taus, i) => moves(trackSegs(taus), trackSegs(after[i] ?? [])));
  if (tracks.every((t) => t.every((s) => Math.abs(s.lo) <= AT_EDGE && Math.abs(s.hi) <= AT_EDGE))) return undefined;
  const sequence = overlaid(tracks);
  const ofAny = shiftIn(sequence), perTrack = tracks.map(shiftIn);
  return {
    ofTrack: (track, t) => (tracks[track]?.length ? perTrack[track] : ofAny)(t).lo,
    ofAll: (t) => {
      const { lo, hi } = ofAny(t);
      return hi - lo > AT_EDGE ? undefined : lo;
    },
    // two edges a float's width apart hold nothing
    disputed: sequence.filter((s) => s.hi - s.lo > AT_EDGE && s.to - s.from > AT_EDGE).map((s) => [s.from + s.lo, s.to + s.hi]),
  };
}
