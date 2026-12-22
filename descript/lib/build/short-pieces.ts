/**
 * short-pieces.ts — the pieces of a ` ... `-split line too short to say where they are on the tape.
 *
 * In: the draft's segments. Out: a warning for each such piece. Knows nothing of the recording.
 */

import type { ScriptSegment } from "../script.js";
import { stripContinuation } from "./draft-model.js";

/**
 * Each ellipsis piece anchors independently in audio (Tier 0 next-line picks
 * the first occurrence in the priorEnd window). A piece with too few words
 * can match a wrong occurrence — e.g. "Yeah ... so the burger thing" picks the
 * first "Yeah" after priorEnd, which may not be the one that precedes "so the
 * burger thing" in audio. Surface those for human review at build time.
 *
 * Threshold is conservative — 3+ words is usually enough to be locally unique
 * within a 60-second priorEnd window.
 */
export const MIN_ELLIPSIS_PIECE_WORDS = 3;

export type EllipsisShortWarning = {
  segment: ScriptSegment;
  pieceIndex: number;
  groupSize: number;
  wordCount: number;
};

export function findShortEllipsisPieces(segments: ScriptSegment[]): EllipsisShortWarning[] {
  const warnings: EllipsisShortWarning[] = [];
  let group: ScriptSegment[] = [];

  const flush = () => {
    if (group.length < 2) {
      group = [];
      return;
    }
    for (let i = 0; i < group.length; i++) {
      const seg = group[i];
      const stripped = i === 0 ? seg.text : stripContinuation(seg.text);
      const wordCount = stripped.split(/\s+/).filter(Boolean).length;
      if (wordCount < MIN_ELLIPSIS_PIECE_WORDS) {
        warnings.push({ segment: seg, pieceIndex: i, groupSize: group.length, wordCount });
      }
    }
    group = [];
  };

  for (const seg of segments) {
    if (seg.type !== "speech") {
      flush();
      continue;
    }
    group.push(seg);
    if (!seg.continuesAsParagraph) flush();
  }
  flush();

  return warnings;
}
