/**
 * fst/lane-words.ts — the words of one track as its lane shows them, each with what became of it.
 *
 *   in      a resolved track, and the words its sequence says
 *   out     the track's words on the sequence clock, every one with a state
 *   not     how a word is drawn (client/word-marks.ts)
 *
 * A word is left out only when it has no time on the sequence: the audio around it was moved or
 * cut, so no place is its own (remapToSequenceTime).
 */
import { AT_EDGE, outEnd, trackSegs, type TrackSeg } from "../coordinate-clock.js";
import type { SeqT, TrackT } from "../clock-types.js";
import { remapToSequenceTime } from "../resolve-formatted-words.js";
import type { FormattedWord, ResolvedTrack } from "../types.js";

/**
 * What became of a word on its track. A word that is two of these is the first that applies:
 *   silenced   no clip of the track plays it: it lies under a silence
 *   dominated  the track plays it, and the sequence's text does not have it
 *   cut        a clip edge goes through it, so part of it plays
 *   played     the track plays it whole and the sequence's text has it
 */
export type LaneWordState = "silenced" | "dominated" | "cut" | "played";

/** A word on a lane. `k` is the lane. */
export interface LaneWord<T extends number = number> { t: T; e: T; w: string; k: number; state: LaneWordState }

/** One word in the track's list and in the sequence's can start this far apart (seconds): the two are stored apart. */
const SAME_WORD_S = 0.02;

/** The recording times where a clip begins or ends, in order, but not where two clips play on without a break. */
function clipEdges(segs: readonly TrackSeg[]): TrackT[] {
  const joined = (a: TrackSeg | undefined, b: TrackSeg | undefined): boolean =>
    !!a && !!b && Math.abs(b.srcStart - a.srcEnd) <= AT_EDGE && Math.abs(b.outStart - outEnd(a)) <= AT_EDGE;
  return segs.flatMap((s, i) => [...(joined(segs[i - 1], s) ? [] : [s.srcStart]), ...(joined(s, segs[i + 1]) ? [] : [s.srcEnd])]).sort((a, b) => a - b);
}

/** Is there an edge inside the word? */
function edgeIn(edges: readonly number[], from: number, to: number): boolean {
  let lo = 0, hi = edges.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (edges[m] <= from + AT_EDGE) lo = m + 1; else hi = m; }
  return lo < edges.length && edges[lo] < to - AT_EDGE;
}

/** Asked of words in time order: does the sequence have this one, said by the same speaker? */
function saidIn(sequence: readonly FormattedWord<SeqT>[]): (w: Pick<FormattedWord<SeqT>, "bare" | "startTime" | "speaker">) => boolean {
  const said = [...sequence].sort((a, b) => a.startTime - b.startTime);
  let from = 0;
  return ({ bare, startTime, speaker }) => {
    while (from < said.length && said[from].startTime < startTime - SAME_WORD_S) from++;
    for (let i = from; i < said.length && said[i].startTime <= startTime + SAME_WORD_S; i++) {
      const by = said[i].speaker?.speakerId;
      if (said[i].bare === bare && (!by || !speaker?.speakerId || by === speaker.speakerId)) return true;
    }
    return false;
  };
}

/** A track's words in time order, on lane `k`. `sequence`: the words of the sequence it is in, undefined for a track in none. */
export function laneWords(track: ResolvedTrack, k: number, sequence: readonly FormattedWord<SeqT>[] | undefined): LaneWord<SeqT>[] {
  const taus = track.scene.timeline?.superTau?.taus ?? [], edges = clipEdges(trackSegs(taus)), starts = new Set<number>(), out: LaneWord<SeqT>[] = [];
  const played = remapToSequenceTime(track.formattedWords.map(({ bare, formatted, startTime, endTime, speaker }) => {
    starts.add(startTime);
    return { bare, formatted, startTime, endTime, speaker, cut: edgeIn(edges, startTime, endTime) };
  }), taus).sort((a, b) => a.startTime - b.startTime);
  const said = sequence ? saidIn(sequence) : () => true;
  for (const w of played) out.push({ t: w.startTime, e: w.endTime, w: w.formatted || w.bare, k, state: !said(w) ? "dominated" : w.cut ? "cut" : "played" });
  const silenced = remapToSequenceTime(track.alignment.filter((w) => !starts.has(w.startTime)), taus);
  for (const w of silenced) out.push({ t: w.startTime, e: w.endTime, w: w.word, k, state: "silenced" });
  return out.sort((a, b) => a.t - b.t);
}
