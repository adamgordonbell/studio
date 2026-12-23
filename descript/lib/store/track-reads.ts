/**
 * track-reads.ts — a sequence's tracks as plain data: what every step of a rebuild reads.
 *
 *   in      a resolved sequence, drafts of an edit in progress included
 *   out     each track's scene id, clips, words and energies as they are now
 *   not     anything of the sequence itself
 */
import { plainOf } from "../plain.js";
import type { RawWord } from "../text-layer.js";
import type { AudioEnergies, ResolvedSequence, TrackTau } from "../types.js";

/**
 * What a rebuild reads of each track, as plain data (lib/plain.ts): the ~28k-word pairing and
 * owner scan take ~490 ms through a draft's proxies and ~130 ms without. They are the values the
 * batch has made so far, its new words for a recording included.
 */
export interface TrackReads {
  sceneId: string;
  taus: TrackTau[];
  alignment: RawWord[];
  energies?: AudioEnergies;
}

export function trackReads(seq: ResolvedSequence): TrackReads[] {
  return seq.tracks.map((t) => ({
    sceneId: t.scene.id,
    taus: plainOf(t.scene.timeline.superTau.taus),
    alignment: plainOf(t.alignment),
    energies: plainOf(t.mediaRef.audio?.energies),
  }));
}
