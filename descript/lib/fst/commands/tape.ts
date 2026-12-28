/**
 * commands/tape.ts — which recorded tape a stretch of a timeline is over, and where that tape is now.
 *
 * A cut's time is on its clip's clock, sequence time as a rule, and a spread moves every sequence time after
 * it. The recordings do not move. So a stretch is kept as its TAPE: on each track, the bands of the recording
 * between its two ends, silenced ones too. Silencing a word does not move the tape under it; putting silence
 * in does, and has no tape.
 *
 *   in      a project, the media a clip cites (a sequence or a recording), a stretch of it or some tape
 *   out     the tape of the stretch; every stretch that is over exactly that tape
 *   owns    when two tapes are the same, and what tape is under a silence
 *   not     compositions, edits, or which of several stretches is meant
 *
 * Tracks go by their track scene's id, not by speaker as `Place` does (lib/place.ts): a track silenced whole
 * has no speaker to be found by, and a command must still find it.
 */
import { DIRECT_CLOCK } from "../../audio/track-clock.js";
import { earlier, later, plus, refAsTrack, type RefT, type TrackT } from "../../clock-types.js";
import { AT_EDGE, clip, outEnd, outOf, trackPlaces, trackSegs, type Seg } from "../../coordinate-clock.js";
import { isAudioTau, type ResolvedProject, type ResolvedTrack, type TrackTau } from "../../types.js";
import { mapSpacers } from "../spacer-spans.js";

export type Band = readonly [TrackT, TrackT];
/** Track scene id (or a recording's ref, for a clip that cites one) → its bands, in the order they play. */
export type Tape = Readonly<Record<string, readonly Band[]>>;

/** s — ends this near are one end: above float noise and the spread's grid, far below any edit. */
export const TOL = 1e-4;

type LaneSeg = Seg<RefT, TrackT>;
export interface Lane {
  id: string;
  /** what it plays, in clock order */
  heard: readonly LaneSeg[];
  /** `heard`, and the tape under each silence that is as long as the tape it hides */
  recorded: readonly LaneSeg[];
}

/** A silence at the start or the end of a track has audio on one side only, so nothing says that all of it hides
 *  tape, and it would be read as so many seconds of it with silence put in among them. It is believed when it
 *  comes out at the recording's own start or end. */
function reachesTheEnds(track: ResolvedTrack): (s: { tau: TrackTau; src: readonly [RefT, RefT] | null }) => boolean {
  const { taus } = track.scene.timeline.superTau, plays = taus.map((t) => isAudioTau(t));
  const [first, last] = [plays.indexOf(true), plays.lastIndexOf(true)];
  const spacers = mapSpacers(taus, track.mediaRef.id), end = track.mediaRef.audio?.duration;
  const from = spacers[0]?.src?.[0], to = spacers.at(-1)?.src?.[1];
  const head = from !== undefined && Math.abs(from) < TOL, tail = to !== undefined && end !== undefined && Math.abs(to - end) < TOL;
  const at = new Map(taus.map((t, i) => [t, i]));
  return ({ tau }) => { const i = at.get(tau) ?? -1; return i < first ? head : i > last ? tail : true; };
}

/** One track's lane. */
export function laneOf(track: ResolvedTrack): Lane {
  const taus = track.scene.timeline.superTau.taus;
  const heard = trackSegs(taus);
  const starts = new Map(trackPlaces(taus).map((p) => [p.tau, p.start]));
  const under = mapSpacers(taus, track.mediaRef.id).filter(reachesTheEnds(track)).flatMap(({ tau, src, speed }): LaneSeg[] => {
    const outStart = starts.get(tau);
    return src && outStart !== undefined ? [{ outStart, refId: track.mediaRef.id, srcStart: refAsTrack(src[0]), srcEnd: refAsTrack(src[1]), speed: speed || 1 }] : [];
  });
  return { id: track.scene.id, heard, recorded: [...heard, ...under].sort((a, b) => a.outStart - b.outStart) };
}

/** The lanes a clip that cites `ref` plays. */
export function lanesOf(project: ResolvedProject, ref: string): Lane[] {
  const sequence = project.sequences.find((s) => s.mediaRef.id === ref);
  return sequence ? sequence.tracks.map(laneOf) : [{ id: ref, heard: DIRECT_CLOCK, recorded: DIRECT_CLOCK }];
}

/** Bands that go on one from the other, made one. */
function joinedBands(segs: readonly Pick<LaneSeg, "srcStart" | "srcEnd">[]): Band[] {
  const out: [TrackT, TrackT][] = [];
  for (const { srcStart, srcEnd } of segs) {
    const last = out.at(-1);
    if (last && Math.abs(last[1] - srcStart) < TOL) last[1] = srcEnd;
    else out.push([srcStart, srcEnd]);
  }
  return out;
}

/** The tape between two instants of the media the lanes are of. */
export function tapeBetween(lanes: readonly Lane[], from: RefT, to: RefT): Tape {
  return Object.fromEntries(lanes.flatMap((l): [string, Band[]][] => {
    const bands = joinedBands(clip(l.recorded, from, to).filter((s) => s.srcEnd - s.srcStart > TOL));
    return bands.length > 0 ? [[l.id, bands]] : [];
  }));
}

export function sameTape(a: Tape, b: Tape): boolean {
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => {
    const [x, y] = [a[id], b[id] ?? []];
    return x.length === y.length && x.every(([p, q], i) => Math.abs(p - y[i][0]) < TOL && Math.abs(q - y[i][1]) < TOL);
  });
}

export const bandsMeet = (a: readonly Band[], b: readonly Band[], within = -AT_EDGE): boolean =>
  a.some(([p, q]) => b.some(([x, y]) => earlier(q, y) - later(p, x) > -within));
/** Whether two tapes have some in common; `within`: or come this near. */
export const tapesMeet = (a: Tape, b: Tape, within?: number): boolean =>
  Object.keys(a).some((id) => b[id] !== undefined && bandsMeet(a[id], b[id], within));

/** Where a band's first instant starts to play; `last`: where its last one ends. An instant at an edge is on
 *  the band's own side of it. */
const startsAt = (l: Lane, t: TrackT): RefT[] => l.recorded.flatMap((s) => (s.srcStart - TOL <= t && t < s.srcEnd - TOL ? [outOf(s, later(t, s.srcStart))] : []));
const endsAt = (l: Lane, t: TrackT): RefT[] => l.recorded.flatMap((s) => (s.srcStart + TOL < t && t <= s.srcEnd + TOL ? [outOf(s, earlier(t, s.srcEnd))] : []));
const distinct = (ts: RefT[]): RefT[] => [...ts].sort((a, b) => a - b).filter((t, i, all) => i === 0 || t - all[i - 1] >= TOL);

export interface Span { from: RefT; to: RefT }

/** Every stretch that is over this tape: all of it, on every track, and nothing else. A silence put in
 *  between its ends is in the stretch. */
export function findTape(lanes: readonly Lane[], tape: Tape): Span[] {
  const at = (of: typeof startsAt, which: 0 | -1, end: 0 | 1) => distinct(lanes.flatMap((l) => {
    const band = tape[l.id]?.at(which);
    return band ? of(l, band[end]) : [];
  }));
  const [starts, ends] = [at(startsAt, 0, 0), at(endsAt, -1, 1)];
  return starts.flatMap((from) => ends.filter((to) => to > from && sameTape(tapeBetween(lanes, from, to), tape)).map((to) => ({ from, to })));
}

/** Whether tape begins right at `from` and ends right at `to`: a stretch with an end in a silence that was
 *  put in has nothing there to be found by. */
export function endsOnTape(lanes: readonly Lane[], { from, to }: Span): boolean {
  return lanes.some((l) => l.recorded.some((s) => s.outStart <= plus(from, TOL) && outEnd(s) > plus(from, TOL)))
    && lanes.some((l) => l.recorded.some((s) => s.outStart < plus(to, -TOL) && outEnd(s) >= plus(to, -TOL)));
}

/** The parts of `band` in `segs`, each where it plays. */
export function partsIn(segs: readonly LaneSeg[], [a, b]: Band): { band: Band; at: Span }[] {
  return segs.flatMap((s) => {
    const lo = later(a, s.srcStart), hi = earlier(b, s.srcEnd);
    return hi - lo > TOL ? [{ band: [lo, hi] as const, at: { from: outOf(s, lo), to: outOf(s, hi) } }] : [];
  });
}
