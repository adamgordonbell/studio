/**
 * fst/track-silences.ts — where a track plays nothing, and which piece of its recording lies under it.
 *
 *   in      a track's clips
 *   out     each silence on the sequence's clock: a mute with the recording under it, or a silence put in
 *   not     one spacer at a time, as a lane draws and restores them (removed-spans.ts)
 */
import { plus, type PlayDur, type RecDur, type SeqT, type TrackT } from "../clock-types.js";
import { trackSlots, type Stretch, type TrackSeg } from "../coordinate-clock.js";
import type { TrackTau } from "../types.js";
import { recordedUnder, silencedIn } from "./removed-spans.js";

/** A stretch of the sequence in which a track plays nothing, and what its recording has there:
 *    muted    `under` is the piece of the recording that would play there
 *    empty    nothing: the silence was put in (a spread), or the recording had not begun
 *    unknown  the clips either side do not say which piece was taken out */
export type Silence = Stretch<SeqT> & ({ kind: "muted"; under: TrackSeg } | { kind: "empty" | "unknown"; under?: undefined });

/** s — clip edges are stored rounded, so a silence and what it took can differ by this much. */
const GAP_EPS = 0.002;

/** Every silence of a track, in order. Silences side by side are read together: one of them can be a mute
 *  and the next a silence a spread put in. */
export function silencesOf(taus: TrackTau[]): Silence[] {
  const out: Silence[] = [];
  let before: TrackSeg | undefined, gaps: Stretch<SeqT>[] = [];
  const close = (after?: TrackSeg): void => {
    if (gaps.length) out.push(...silencesBetween(gaps, before, after));
    gaps = [];
  };
  for (const s of trackSlots(taus)) {
    if (s.kind === "gap") gaps.push({ start: s.outStart, end: s.outEnd });
    else {
      close(s.seg);
      before = s.seg;
    }
  }
  close();
  return out;
}

function silencesBetween(gaps: Stretch<SeqT>[], a: TrackSeg | undefined, b: TrackSeg | undefined): Silence[] {
  const all: Stretch<SeqT> = { start: gaps[0].start, end: gaps[gaps.length - 1].end };
  const len: PlayDur = all.end - all.start;
  const muted = (at: Stretch<SeqT>, srcStart: TrackT, of: TrackSeg): Silence =>
    ({ ...at, kind: "muted", under: { outStart: at.start, refId: of.refId, srcStart, srcEnd: plus(srcStart, recordedUnder(at.end - at.start, of)), speed: of.speed } });
  const empty = (from: SeqT, to: SeqT): Silence[] => (to - from > GAP_EPS ? [{ start: from, end: to, kind: "empty" }] : []);
  if (a && !b) return [muted(all, a.srcEnd, a)];
  if (b && !a) {
    const recorded: PlayDur = Math.min(len, b.srcStart / b.speed); // what of the recording comes before the first clip
    const from = plus(all.end, -recorded);
    return [...empty(all.start, from), ...(recorded > GAP_EPS ? [muted({ start: from, end: all.end }, plus(b.srcStart, -recordedUnder(recorded, b)), b)] : [])];
  }
  if (!a || !b || a.refId !== b.refId) return [{ ...all, kind: "unknown" }];
  const jump: RecDur = b.srcStart - a.srcEnd;
  if (Math.abs(jump) <= GAP_EPS) return [{ ...all, kind: "empty" }];
  const runs = [all, ...gaps.flatMap((from, i) => gaps.slice(i).map((to) => ({ start: from.start, end: to.end })).filter((r) => r.end - r.start < len))];
  const fits = runs.flatMap((at) => {
    const of = silencedIn(at.end - at.start, jump, [a, b], GAP_EPS);
    return of ? [{ at, of }] : [];
  });
  if (fits.length === 0 || (fits.length > 1 && fits[0].at !== all)) return [{ ...all, kind: "unknown" }];
  const [{ at, of }] = fits;
  return [...empty(all.start, at.start), muted(at, a.srcEnd, of), ...empty(at.end, all.end)];
}
