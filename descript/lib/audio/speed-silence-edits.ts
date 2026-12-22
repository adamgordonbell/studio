/**
 * speed-silence-edits.ts — Bridge from speed-silence's SpeedEdit[] to store-layer Edit[].
 *
 * Maps index-based SpeedEdit to ID-based Edit (replaceTau).
 * Text is omitted — applyEdits derives it from alignment.
 */

import type { Edit, TauSpec } from "../store/types.js";
import type { Tau } from "../types.js";
import type { SpeedEdit } from "./speed-silence.js";

/**
 * Convert speed-silence's internal SpeedEdit[] to store-layer Edit[].
 *
 * Each SpeedEdit splits a tau into segments with different playback speeds.
 * Each segment becomes a TauSpec with its own speed value.
 */
export function speedEditsToStoreEdits(speedEdits: SpeedEdit[], taus: Tau[]): Edit[] {
  return speedEdits.map((edit): Edit => {
    const tau = taus[edit.tauIndex];
    const as = tau.audioSegment!;

    return {
      type: "replaceTau",
      tauId: tau.id,
      newTaus: edit.segments.map(
        (seg, i): TauSpec => ({
          mediaRefId: as.mediaRefId,
          offset: seg.offset,
          duration: seg.duration,
          speed: seg.speed,
          gain: as.gain,
          suppressAutoMerge: true,
          // only on the piece that keeps the clip's id: a second copy would repeat effect ids
          effects: i === 0 ? as.effects : undefined,
          ...(tau.isBlocked ? { isBlocked: true } : {}), // a muted clip's pieces stay muted
        }),
      ),
    };
  });
}
