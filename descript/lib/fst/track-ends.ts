/**
 * track-ends.ts — where a span of a sequence is once the sequence has grown.
 *
 * In: the tracks' clocks and a span, when an edit is recorded (`endsOn`); later, the clocks then and what was
 * recorded (`spanNow`). Out: the span's place now, or null when it cannot be told.
 *
 * Owns: what the row of a composition's edit says about its place (`TrackEnds`): for each end and each track, the
 * audio of that track's recording just before and just after it, which no edit moves. One track is not enough.
 * A spread puts silence into one track at one point and into the other at another, and moves the composition's
 * clips at the later of the two: in between, an edge stays with the track that has not moved there yet.
 *
 * Not here: which clip has the span, and whether it may be changed (revert.ts).
 */
import { earlier, later, plus, type SeqT, type TrackT } from "../clock-types.js";
import { outEnd, outOf, SAME, srcOf, type TrackSeg } from "../coordinate-clock.js";
import type { TrackName } from "../id-types.js";

/** The last of a track's audio before a place, or the first after it: when it is in the recording, and how many
 *  seconds of silence are between. Null: there is none on that side. */
type Beside = [t: TrackT, by: number] | null;
export interface EndOnTrack { before: Beside; after: Beside }
/** A span's two ends on one track. */
export type TrackEnds = [EndOnTrack, EndOnTrack];
type Clocks = ReadonlyMap<TrackName, readonly TrackSeg[]>;
/** Which edge of a clip an end of the span is: the end of the one before it, or the start of one. A clip that ends
 *  where silence is put in stays, and one that starts there moves (`stretchCompReferences`). */
export type Edge = "ends" | "starts";

function endOn(segs: readonly TrackSeg[], at: SeqT): EndOnTrack {
  const last = segs.filter((s) => s.outStart < at - SAME).at(-1), next = segs.find((s) => outEnd(s) > at + SAME);
  return {
    before: last ? (outEnd(last) >= at - SAME ? [srcOf(last, at), 0] : [last.srcEnd, at - outEnd(last)]) : null,
    after: next ? (next.outStart <= at + SAME ? [srcOf(next, at), 0] : [next.srcStart, next.outStart - at]) : null,
  };
}
export const endsOn = (segs: readonly TrackSeg[], span: readonly [SeqT, SeqT]): TrackEnds => [endOn(segs, span[0]), endOn(segs, span[1])];

/** Where a moment of the recording is on the track. One silenced since is as far from the audio on both sides as
 *  it is in the recording; when the silence is not as long as what it hides, that is two places, and it is lost.
 *  With audio on one side only, it is where that says if that is where it was (`was`). */
function placeOf(segs: readonly TrackSeg[], t: TrackT, side: "before" | "after", was: SeqT): SeqT | undefined {
  const holds = segs.find((s) => (side === "before" ? s.srcStart < t - SAME && s.srcEnd >= t - SAME : s.srcStart <= t + SAME && s.srcEnd > t + SAME));
  if (holds) return outOf(holds, t);
  const left = segs.filter((s) => s.srcEnd <= t + SAME).reduce<TrackSeg | undefined>((x, s) => (x && x.srcEnd > s.srcEnd ? x : s), undefined);
  const right = segs.filter((s) => s.srcStart >= t - SAME).reduce<TrackSeg | undefined>((x, s) => (x && x.srcStart < s.srcStart ? x : s), undefined);
  const [l, r] = [left, right].map((s) => s && outOf(s, t));
  if (l !== undefined && r !== undefined) return Math.abs(l - r) < SAME ? l : undefined;
  return [l, r].find((x) => x !== undefined && Math.abs(x - was) < SAME);
}

/** The least and the most an end can be at now, by one track. Null: its audio there is gone since. */
function rangeNow(segs: readonly TrackSeg[], { before, after }: EndOnTrack, was: SeqT, edge: Edge): [SeqT, SeqT] | null {
  const by = (x: Beside, side: "before" | "after"): SeqT | undefined => {
    if (!x) return undefined;
    const far = side === "before" ? x[1] : -x[1], at = placeOf(segs, x[0], side, plus(was, -far));
    return at === undefined ? undefined : plus(at, far);
  };
  const from = before ? by(before, "before") : was; // a track's start does not move
  const to = after ? by(after, "after") : from;
  // the audio right at it, on the side it goes with
  if (edge === "ends" && before?.[1] === 0 && from !== undefined) return [from, from];
  if (edge === "starts" && after?.[1] === 0 && to !== undefined) return [to, to];
  if (from !== undefined && to !== undefined) return [earlier(from, to), later(from, to)];
  return [from, to].some((x) => x !== undefined && Math.abs(x - was) < SAME) ? [was, was] : null;
}

/** Where a span is now. `on`: its ends on each track, as recorded. `edges`: what they are edges of. */
export function spanNow(clocks: Clocks, was: readonly [SeqT, SeqT], on: readonly { track: TrackName; ends: TrackEnds | undefined }[], edges: readonly [Edge, Edge]): [SeqT, SeqT] | null {
  const [a, b] = ([0, 1] as const).map((k): SeqT | null => {
    const ranges = on.flatMap(({ track, ends }) => { const segs = clocks.get(track); return ends && segs ? [rangeNow(segs, ends[k], was[k], edges[k])] : []; });
    const known = ranges.filter((r) => r !== null);
    if (known.length < ranges.length) return null;
    if (known.length === 0) return was[k];
    const least = known.map((r) => r[0]).reduce(earlier), most = known.map((r) => r[1]).reduce(earlier);
    if (most - least > SAME) return null;
    return Math.abs(least - was[k]) < SAME ? was[k] : least; // where it was: to the bit
  });
  return a === null || b === null ? null : [a, b];
}
