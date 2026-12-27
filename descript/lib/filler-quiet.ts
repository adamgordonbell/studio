/**
 * filler-quiet.ts — is a filler free to MUTE: is there real quiet just before it and just after it?
 *
 *   in      a speaker's level and word tiles, and a word (or a run of them) on that speaker's track
 *   out     the stretch from the quiet before it to the quiet after it, or which side has none
 *   owns    what counts as quiet beside a filler, and how far a mute may reach
 *   not     what may be CUT (`category`, filler-detect.ts): that is a stricter question, about the join a cut makes
 *
 * `category` asks if an edge is within 10 dB of the noise floor. On a gated or denoised recording the floor is digital
 * silence, so that is -70 dBFS, and a real pause between two words that only gets to -62 fails it. A mute makes no
 * join: it needs its two ends where nothing is heard, which is a level under the SPEECH, on any recording.
 *
 * A mute never goes past a neighbouring word's tile to find its quiet. The quiet on the far side of a short word
 * ("it's, like") is real, and muting from there takes the word too, though the transcript may not show it lost.
 *
 * "Free" asks for the quiet to last. Where it is there but brief (`short`), the mute can still be made, by someone who
 * has listened; it goes in no batch.
 */
import { earlier, later, plus, type TrackT } from "./clock-types.js";
import { dbFromAmp } from "./energy-db.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";
import { kthSmallest } from "./audio/order-stat.js";
import type { WordTile } from "./tiling.js";

/** dB — quiet is this far under the speaker's speech level */
const UNDER_SPEECH = 40;
/** s — for this long: one frame can be the closure of a "t" or a "k" */
const HOLD = 0.02;
/** s — and for this long to be free: under it the two words are close to being said as one, and only an ear can tell */
const FREE_HOLD = 0.04;
/** s — how far from the word it may be, with no word between */
const REACH = 0.15;
/** s — how far inside a tile's edge it may be, this word's or its neighbour's: about how exact an edge is */
const SLACK = 0.02;

export interface QuietSpan { t0: TrackT; t1: TrackT }
export type Side = "before" | "after" | "both sides";
/** `short`: there is quiet to mute it between, too brief on this side to call it free. */
export type FillerQuiet = { span: QuietSpan; short?: Side } | { none: Side };
const sideOf = (before: boolean, after: boolean): Side | undefined => (before && after ? "both sides" : before ? "before" : after ? "after" : undefined);

/** Level under which a track is quiet; per envelope and words, since each edit asks again. */
const levels = new WeakMap<Float64Array, number>();
export function quietDb({ rms, hz }: Pick<TrackEnergy, "rms" | "hz">, words: readonly WordTile<TrackT>[]): number {
  const known = levels.get(rms);
  if (known !== undefined) return known;
  const said = words.flatMap((w) => [...rms.subarray(Math.round(w.start * hz), Math.round(w.end * hz))]);
  const db = said.length === 0 ? -Infinity : dbFromAmp(kthSmallest(Float64Array.from(said), said.length, Math.floor(said.length * 0.9))) - UNDER_SPEECH;
  levels.set(rms, db);
  return db;
}

/** The quiet beside `words[i]` … `words[j]`, which are said together. */
export function quietAround(track: Pick<TrackEnergy, "rms" | "hz">, words: readonly WordTile<TrackT>[], i: number, j: number): FillerQuiet {
  const { rms, hz } = track, under = quietDb(track, words), hold = Math.max(1, Math.round(HOLD * hz));
  const quiet = (k: number): boolean => k >= 0 && k < rms.length && dbFromAmp(rms[k]) <= under;
  const { start } = words[i], { end } = words[j], frame = (t: number) => Math.round(t * hz);
  /** The first quiet met going `way` from frame `from`, wholly this side of `to`: the middle of it, and if it lasts. */
  const first = (from: number, to: number, way: 1 | -1): { at: TrackT; lasts: boolean } | undefined => {
    for (let k = from; way > 0 ? k + hold <= to : k - hold >= to; k += way) {
      const lo = way > 0 ? k : k - hold;
      if (!Array.from({ length: hold }, (_, n) => quiet(lo + n)).every(Boolean)) continue;
      let [a, b] = [lo, lo + hold]; // all of it, whichever word's tile it is in
      while (quiet(a - 1)) a--;
      while (quiet(b)) b++;
      return { at: plus(start, (lo + hold / 2) / hz - start), lasts: b - a >= FREE_HOLD * hz };
    }
    return undefined;
  };
  const slack = Math.min(SLACK, (end - start) / 4);
  const [low, high] = [i > 0 ? words[i - 1].end : plus(start, -REACH), j + 1 < words.length ? words[j + 1].start : plus(end, REACH)]; // the neighbours
  const before = first(frame(start + slack), frame(Math.max(start - REACH, low - SLACK, 0)), -1);
  const after = first(frame(end - slack), Math.min(frame(Math.min(end + REACH, high + SLACK)), rms.length), 1);
  if (!before || !after) return { none: sideOf(!before, !after) ?? "both sides" };
  const short = sideOf(!before.lasts, !after.lasts);
  return { span: { t0: later(before.at, low), t1: earlier(after.at, high) }, ...(short ? { short } : {}) };
}
