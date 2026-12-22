/**
 * trim-silence-edits.ts — Bridge from trim-silence's TauEdit[] to store-layer Edit[].
 *
 * Maps index-based TauEdit to ID-based Edit (replaceTau).
 * Text is omitted — applyEdits derives it from alignment.
 */

import type { Edit, TauSpec } from "../store/types.js";
import type { Tau, TauEdit } from "../types.js";

/**
 * Convert trim-silence's internal TauEdit[] to store-layer Edit[].
 *
 * Each TauEdit references a tau by index. This function looks up the tau,
 * extracts its ID and audioSegment properties, and produces a replaceTau
 * edit with appropriate TauSpec[].
 */
export function trimEditsToStoreEdits(tauEdits: TauEdit[], taus: Tau[]): Edit[] {
  return tauEdits.map((edit): Edit => {
    const tau = taus[edit.tauIndex];
    const as = tau.audioSegment!;
    const mute = tau.isBlocked ? { isBlocked: true } : {}; // a muted clip's pieces stay muted

    switch (edit.type) {
      case "remove":
        return {
          type: "replaceTau",
          tauId: tau.id,
          newTaus: [],
        };

      case "shrink":
        return {
          type: "replaceTau",
          tauId: tau.id,
          newTaus: [
            {
              mediaRefId: as.mediaRefId,
              offset: edit.newOffset,
              duration: edit.newDuration,
              gain: as.gain,
              speed: as.speed,
              suppressAutoMerge: true,
              effects: as.effects,
              ...mute,
            },
          ],
        };

      case "split":
        return {
          type: "replaceTau",
          tauId: tau.id,
          newTaus: edit.keeps.map(
            (k, i): TauSpec => ({
              mediaRefId: as.mediaRefId,
              offset: k.offset,
              duration: k.duration,
              gain: as.gain,
              speed: as.speed,
              suppressAutoMerge: true,
              // only on the piece that keeps the clip's id: a second copy would repeat effect ids
              effects: i === 0 ? as.effects : undefined,
              ...mute,
            }),
          ),
        };
    }
  });
}
