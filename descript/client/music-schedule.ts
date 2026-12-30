// client/music-schedule.ts — which music sounds in a stretch of the composition, from where in its files, and
// how loud from moment to moment.
//
// In: the beds, a stretch of composition time. Out: nodes for Web Audio, on a clock that starts with the
// stretch. Must not know: the audio context, the page, or whether music is on.
import { plus, type CompT, type RefT } from "../lib/clock-types.js";
import { bendsOf, gainAt, type MusicBed, type MusicLayer } from "../lib/fst/music-view.js";

export interface MusicNode {
  ref: string;
  /** seconds after the stretch begins */
  at: number;
  /** where in the recording, and how much of it */
  offset: RefT;
  dur: number;
  rate: number;
  /** the gain, straight from each point to the next; `t` as `at` */
  gain: { t: number; v: number }[];
}

function nodeOf(l: MusicLayer, from: CompT, to: CompT): MusicNode | null {
  const a = l.start < from ? from : l.start, b = l.end > to ? to : l.end;
  if (b - a < 1e-3 || l.gain === 0) return null;
  const gain = [a, ...bendsOf(l).filter((t) => t > a && t < b), b].map((t) => ({ t: t - from, v: gainAt(l, t) }));
  return { ref: l.ref, at: a - from, offset: plus(l.offset, (a - l.start) * l.speed), dur: (b - a) * l.speed, rate: l.speed, gain };
}

/** What sounds from `from` to `to`. */
export function musicNodes(beds: readonly MusicBed[], from: CompT, to: CompT): MusicNode[] {
  return beds.flatMap((b) => b.layers).flatMap((l) => nodeOf(l, from, to) ?? []);
}

/**
 * How long after `from` an instant of the composition sounds. Speech is played with the clips of a cut laid
 * over each other by a hair (`REALITY_XFADE`), so by the end of a window of many cuts it is ahead of the
 * composition's clock; music goes in where the words are. `seams`: when each cut sounds.
 */
export function soundsAfter(t: CompT, from: CompT, seams: readonly number[], lap: number): number {
  const after = t - from;
  return after - lap * seams.filter((s, i) => s + i * lap < after).length;
}

/** Where playback ends: with the last word, or when the music under it has run out. */
export const playEnd = (total: CompT, beds: readonly MusicBed[]): CompT => beds.reduce((t, b) => (b.end > t ? b.end : t), total);

/** Is music heard at this speed? It starts off above 1x: music played fast is in the way of listening for words. */
export const musicHeard = (heard: { slow: boolean; fast: boolean }, rate: number): boolean => (rate > 1 ? heard.fast : heard.slow);
