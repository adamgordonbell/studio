/**
 * mute-together.ts — of several words to mute, which may be: a mute that takes another word is left out.
 *
 *   in      the words each track has, and the stretches to silence, in the order asked
 *   out     those that may be made, and for each other one the words it would take
 *   owns    that the stretches are judged as they will be made, all of them: two that each take a third of the word
 *           between them take the word, and the later one asked for is left out
 *   not     what a stretch should be (lib/filler-quiet.ts), nor making it
 */
import { asTrack, type TrackT } from "./clock-types.js";
import { tokenKey } from "./word-key.js";
import { wordsInSpan } from "./word-slice.js";

export interface MuteWanted {
  speaker: string;
  /** what is said there, which may go */
  text?: string;
  t0: TrackT;
  t1: TrackT;
}
export interface TrackSaid { formatted: string; startTime: TrackT; endTime: TrackT }

/** The words other than their own that a track no longer says with all of `mutes` made: those that no piece left between
 *  them holds half of, as the mutes will carve them (lib/word-slice.ts). `words` in time order. */
function othersLost(words: readonly TrackSaid[], mutes: readonly MuteWanted[]): string[] {
  const hit = words.filter((w) => mutes.some((m) => w.endTime > m.t0 && w.startTime < m.t1));
  const kept = new Set<TrackSaid>();
  let from = asTrack(0);
  for (const m of [...mutes].sort((a, b) => a.t0 - b.t0)) {
    if (m.t0 > from) for (const w of wordsInSpan(hit, from, m.t0)) kept.add(w);
    if (m.t1 > from) from = m.t1;
  }
  for (const w of wordsInSpan(hit, from, asTrack(Infinity))) kept.add(w);
  const own = mutes.flatMap((m) => (m.text ?? "").split(/\s+/).map(tokenKey));
  return hit.filter((w) => !kept.has(w)).flatMap((w) => {
    const k = own.indexOf(tokenKey(w.formatted));
    if (k < 0) return [w.formatted];
    own.splice(k, 1);
    return [];
  });
}

export function muteTogether<M extends MuteWanted>(wordsOf: (speaker: string) => readonly TrackSaid[], wanted: readonly M[]): { go: M[]; not: { mute: M; takes: string[] }[] } {
  const go: M[] = [], not: { mute: M; takes: string[] }[] = [];
  for (const mute of wanted) {
    const words = wordsOf(mute.speaker), mine = words.filter((w) => w.endTime > mute.t0 && w.startTime < mute.t1);
    // those that share a word with it: any other changes nothing here
    const beside = go.filter((g) => g.speaker === mute.speaker && mine.some((w) => w.endTime > g.t0 && w.startTime < g.t1));
    const takes = othersLost(words, [...beside, mute]);
    if (takes.length > 0) not.push({ mute, takes });
    else go.push(mute);
  }
  return { go, not };
}
