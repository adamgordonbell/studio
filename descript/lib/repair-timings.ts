/**
 * lib/repair-timings.ts — the edits that spread each track's packed word runs over the room around
 * them (`descript repair-timings`).
 */
import { repairDegenerateTimings, type OccupiedInterval, type TimingRepair } from "./clean-into-descript.js";
import { setTrackWordsEdit, unplayedWords } from "./recording-words.js";
import { remapToSequenceTime, seqTimeToSourceTime } from "./resolve-formatted-words.js";
import type { Edit } from "./store/types.js";
import type { ResolvedSequence, ResolvedTrack } from "./types.js";

/** Each track's packed runs repaired: source time, and a track is one speaker, so its neighbours
 *  bound the window. Tracks with nothing to repair are left out. */
export function repairTrackTimings(seq: ResolvedSequence): { track: ResolvedTrack; repairs: TimingRepair[]; edit: Edit }[] {
  const out: { track: ResolvedTrack; repairs: TimingRepair[]; edit: Edit }[] = [];
  for (const track of seq.tracks) {
    // The OTHER tracks' words, expressed in THIS track's source clock — the spread must never
    // land on them (the rollup dedup keeps one speaker per time slice; see repairDegenerateTimings).
    // Nor on this recording's own words that no clip plays: those stay where they are.
    const thisTaus = track.scene.timeline.superTau.taus;
    const occupied: OccupiedInterval[] = unplayedWords(track).map((w) => ({ start: w.startTime, end: w.endTime }));
    for (const other of seq.tracks) {
      if (other.mediaRef.id === track.mediaRef.id) continue;
      for (const w of remapToSequenceTime(other.formattedWords, other.scene.timeline.superTau.taus)) {
        const s = seqTimeToSourceTime(w.startTime, thisTaus);
        const e = seqTimeToSourceTime(w.endTime, thisTaus);
        if (s !== null && e !== null && e > s) occupied.push({ start: s, end: e });
      }
    }
    const { words, repairs } = repairDegenerateTimings(track.formattedWords, occupied);
    if (repairs.length > 0) out.push({ track, repairs, edit: setTrackWordsEdit(track, words) });
  }
  return out;
}
