/**
 * settle-lines.ts — the passes after `placeLines` that decide where on the tape a line comes from.
 *
 * In: the draft's speech lines and what `placeLines` made of them. Out: the outcomes with a fragment
 * placed by its neighbours, the pieces of a split line on the takes closest together, and a line whose
 * words are in several places at the one closest to the lines around it. The steps together are the build's answer to "which place does this line mean": the build asks them, and
 * so does whatever has to know what a build would do (lib/episode/takes.ts).
 */

import type { RefT } from "../clock-types.js";
import type { ScriptSegment } from "../script.js";
import type { AlignmentWord, SpeakerId } from "../types.js";
import { moveToClosestTakes, type ClosestWarning } from "./closest-take.js";
import { bridgeFragments } from "./gap-bridge.js";
import type { Outcomes } from "./line-outcome.js";
import { rescueFragments } from "./rescue-fragment.js";
import type { RouteWords } from "./route-words.js";
import { placeByNeighbours } from "./near-lines.js";

/** `raw`: the tracks' own words by speaker (`rawWordsBySpeaker`). Each pass reads what the one before
 *  it returned. `say`: where each change is said (default: the console). */
export function settleLines(
  lines: readonly ScriptSegment[],
  placed: Outcomes,
  words: RouteWords,
  raw: ReadonlyMap<SpeakerId, readonly AlignmentWord<RefT>[]>,
  say: (line: string) => void = console.log,
): { outcomes: Outcomes; warnings: ClosestWarning[] } {
  const rescued = rescueFragments(lines, placed, words, say);
  const { outcomes, warnings } = moveToClosestTakes(lines, bridgeFragments(lines, rescued, raw, say), words, say);
  return { outcomes: placeByNeighbours(lines, outcomes, words, say), warnings };
}
