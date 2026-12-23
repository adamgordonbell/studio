/**
 * active-words.ts — the words of a recording that a track still plays.
 *
 *   in      a track's clips and the recording's words
 *   out     the words that at least half of falls inside a clip that plays
 *   owns    that rule for a whole track (lib/word-slice.ts has it for one span)
 *   not     sequences and compositions: their words come from the roll-up
 */

import type { RefT } from "./clock-types.js";
import type { AlignmentWord, Tau } from "./types.js";
import { WORD_OCCUPANCY } from "./word-slice.js";
import { isActiveAudioTau, type ActiveAudioTau } from "./coordinate-clock.js";

/**
 * Compute resolved alignment for a track (sequence scene).
 * Returns only alignment words that are fully covered by an audio tau.
 * Words in gaps (spacer taus, excised regions) are excluded.
 */
// A word is "active" if at least half its duration (WORD_OCCUPANCY, lib/word-slice.ts) falls
// inside an active audio tau's range. This asks whether ANY clip covers the word, so an exact
// half counts on either side (`>=`), where a span's own slice gives it to the later span.
export function resolvedAlignmentForTrack<C extends RefT>(
  taus: Tau<C>[],
  alignment: AlignmentWord<C>[],
): AlignmentWord<C>[] {
  // Collect covered ranges from active audio taus
  const audioTaus = taus
    .filter(isActiveAudioTau)
    .sort((a, b) => a.audioSegment.offset - b.audioSegment.offset);

  if (audioTaus.length === 0) return [];

  const covered = (w: AlignmentWord, t: ActiveAudioTau): boolean => {
    const offset = t.audioSegment.offset;
    const end = offset + t.audioSegment.duration;
    const overlap = Math.min(w.endTime, end) - Math.max(w.startTime, offset);
    return overlap >= (w.endTime - w.startTime) * WORD_OCCUPANCY;
  };
  const coveredByAny = (w: AlignmentWord): boolean => audioTaus.some(t => covered(w, t));

  // Indexed form of `coveredByAny` (it was words × clips: ~10M overlap tests per resolve of a
  // long silenced track). A clip that starts at or after the word ends, or ends at or before
  // it starts, overlaps it by <= 0, which can never reach a POSITIVE threshold — so only
  // clips with offset < word end (a prefix of the offset-sorted list, by binary search) whose
  // end > word start are tested, walking back until no earlier clip can reach the word
  // (prefix max of clip ends). Same clips tested by the same expression; any non-finite
  // time, or a threshold that underflows to 0, takes the plain scan.
  const n = audioTaus.length;
  const offs = new Float64Array(n);
  const maxEnd = new Float64Array(n);
  let finite = true;
  for (let i = 0; i < n; i++) {
    const a = audioTaus[i].audioSegment;
    offs[i] = a.offset;
    const end = a.offset + a.duration;
    if (!Number.isFinite(a.offset) || !Number.isFinite(end)) finite = false;
    maxEnd[i] = i === 0 ? end : Math.max(maxEnd[i - 1], end);
  }
  return alignment.filter(w => {
    const wDur = w.endTime - w.startTime;
    if (wDur <= 0) return false;
    if (!finite || !(wDur * WORD_OCCUPANCY > 0) || !Number.isFinite(w.startTime) || !Number.isFinite(w.endTime)) return coveredByAny(w);
    let lo = 0, hi = n; // first clip with offset >= w.endTime
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offs[mid] < w.endTime) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo - 1; j >= 0 && maxEnd[j] > w.startTime; j--) {
      if (covered(w, audioTaus[j])) return true;
    }
    return false;
  });
}
