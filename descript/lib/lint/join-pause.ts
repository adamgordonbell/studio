/**
 * join-pause.ts — how long the pause is at each cut of a composition, and who speaks on either side.
 *
 * In: the project resolved, the tracks' clocks and levels, and one composition. Out: for each place where two
 * heard clips of one recording meet across removed material, the quiet kept from the last voice before the cut
 * to the first after it, and how much more quiet tape lies beside it (`room`).
 *
 * It listens to the level, not to the word labels: a word's tile often runs on over the quiet after it, and on
 * one edited hour half of the sentence ends the labels called tight had a quarter of a second or more.
 */
import { plus, refAsSeq, type RefT } from "../clock-types.js";
import { SAME_EDGE_S } from "../close-seam.js";
import { meanAmp } from "../energy-db.js";
import type { TrackName } from "../id-types.js";
import type { TrackEnergy } from "../audio/resolve-energy.js";
import { citedRefs, type CitedRef } from "../audio/cited-ref.js";
import type { CompView, HeardClip } from "./comp-view.js";
import type { LintInputs } from "./inputs.js";
import { WORD_OCCUPANCY } from "../word-slice.js";

/** s — a pause longer than this on one side of a cut is as long as anyone needs to know */
const REACH = 1.5;
/** s — how finely the tape beside a cut is walked */
const STEP = 0.01;
/** steps — a sound shorter than this is a click, not a voice */
const VOICE = 4;

export interface JoinPause {
  before: HeardClip;
  after: HeardClip;
  /** where the outgoing clip stops and the incoming one starts, on their recording */
  end: RefT;
  start: RefT;
  /** s of quiet left between the voices on either side */
  pause: number;
  /** whose voice is the last before the cut, and the first after it */
  speakers: readonly [TrackName, TrackName];
  /** s of removed tape right after the outgoing clip, or right before the incoming one, that is quiet on every
   *  track and has no word in it: at most `want`. A word the clip has most of already is no word in it, however
   *  far its written end runs on. */
  room(side: "end" | "start", want: number): number;
}

/** The step `k` out from an edge, on a track's own clock: null where the track plays nothing there. */
const stepOn = (ref: CitedRef, tr: TrackEnergy, edge: RefT, way: 1 | -1, k: number) => {
  const from = plus(refAsSeq(edge), (way === 1 ? k : -k - 1) * STEP);
  return ref.windowOn(tr.name)(from, plus(from, STEP));
};

export function joinPauses({ project, clocks, tracks: all }: LintInputs<"project" | "clocks" | "tracks">, comp: CompView): JoinPause[] {
  const cited = citedRefs(project, clocks, "join-pause");
  const out: JoinPause[] = [];
  for (const before of comp.heard) {
    const seam = comp.seamAt(before, "end");
    if (!seam?.beside || seam.gap <= SAME_EDGE_S) continue;
    const { beside: after, to: start, overStruck, gap } = seam, end = plus(before.a.offset, before.a.duration);
    const ref = cited(before.a.mediaRefId), tracks = all.filter((t) => ref.mayRead(t.name));
    /** How loud the step `k` out from `edge` is on a track, for as much of it as the track plays. */
    const step = (tr: TrackEnergy, edge: RefT, way: 1 | -1, k: number): number => {
      const w = stepOn(ref, tr, edge, way, k);
      return w ? meanAmp(tr, w.s0, w.s1) : 0;
    };
    /** The voice nearest an edge, looking one way: whose, and how much quiet is before it. */
    const voice = (edge: RefT, way: 1 | -1, reach: number): { quiet: number; name: TrackName } | undefined => {
      const heard = tracks.flatMap((tr) => {
        for (let k = 0, loud = 0, sum = 0; k * STEP < reach; k++) {
          const amp = step(tr, edge, way, k);
          [loud, sum] = amp > tr.threshold ? [loud + 1, sum + amp] : [0, 0];
          if (loud === VOICE) return [{ quiet: (k + 1 - VOICE) * STEP, name: tr.name, sum }];
        }
        return [];
      });
      const first = Math.min(...heard.map((h) => h.quiet));
      // one voice reaches both microphones: of those that start together, it is the louder one's
      return heard.filter((h) => h.quiet <= first + VOICE * STEP).sort((a, b) => b.sum - a.sum)[0];
    };
    const last = voice(end, -1, Math.min(REACH, before.a.duration)), first = voice(start, 1, Math.min(REACH, after.a.duration));
    if (!last || !first) continue;
    out.push({
      before, after, end, start,
      pause: last.quiet + first.quiet,
      speakers: [last.name, first.name],
      room(side, want) {
        if (overStruck) return 0; // struck clips stand there: an edge cannot go out over them
        const [edge, way] = side === "end" ? [end, 1] as const : [start, -1] as const;
        const quietOn = tracks.map((tr) => {
          const at = stepOn(ref, tr, edge, way, 0);
          const kept = (x: TrackEnergy["words"][number]) => at && (way === 1 ? at.s0 - x.t : x.e - at.s1) >= (x.e - x.t) * WORD_OCCUPANCY;
          const others = tr.words.filter((x) => !kept(x));
          return (k: number) => {
            const w = stepOn(ref, tr, edge, way, k);
            return !w || (meanAmp(tr, w.s0, w.s1) <= tr.threshold && !others.some((x) => x.t < w.s1 && x.e > w.s0));
          };
        });
        const free = (k: number) => quietOn.every((quiet) => quiet(k));
        let k = 0;
        while ((k + 1) * STEP <= Math.min(want, gap - SAME_EDGE_S) + 1e-9 && free(k)) k++;
        return k * STEP;
      },
    });
  }
  return out;
}
