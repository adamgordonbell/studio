/**
 * filtered-out.ts — say of an unplaced line that it is on the tape, in the part not searched.
 *
 * In: the lines, their outcomes, and for each route the retake windows narrowed, its words before
 * that. Out: the reason of such a line replaced. It places nothing: whether the windows were meant
 * (a take a person struck) or not (a line the last draft did not use) is for a person to say.
 */

import type { RefT } from "../clock-types.js";
import type { ScriptSegment } from "../script.js";
import { asSpeakerAlignment, type AlignmentWord, type SpeakerRoute } from "../types.js";
import { matchText } from "./draft-model.js";
import type { Outcomes } from "./line-outcome.js";
import { NEXT_LINE_FUZZY_THRESHOLD, makeGapOccupancy, passageToTimestamps } from "./match-quote.js";
import { routeAlignment } from "./route-words.js";

export interface Narrowed {
  /** The recording's words, before the windows. */
  whole: AlignmentWord<RefT>[];
  /** The compositions whose struck clips turned the windows on. */
  by: string[];
}

export function explainFilteredOut(
  lines: readonly ScriptSegment[],
  outcomes: Outcomes,
  narrowed: ReadonlyMap<SpeakerRoute, Narrowed>,
  oneSpeaker?: boolean,
): Outcomes {
  const out = new Map(outcomes);
  for (const [route, { whole, by }] of narrowed) {
    const words = asSpeakerAlignment(routeAlignment({ ...route, alignment: whole }, oneSpeaker));
    const occupied = makeGapOccupancy(whole);
    for (const seg of lines) {
      const o = outcomes.get(seg);
      if (o?.kind !== "unplaced" || o.route !== route || o.why.kind === "covered" || o.why.kind === "ambiguous") continue;
      const found = passageToTimestamps(matchText(seg), words, undefined, occupied);
      if (!found || found.confidence < NEXT_LINE_FUZZY_THRESHOLD) continue;
      out.set(seg, { ...o, why: { kind: "filtered-out", at: found.startTime, by } });
    }
  }
  return out;
}
