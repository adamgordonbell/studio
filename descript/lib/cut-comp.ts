/**
 * cut-comp.ts — has this composition been cut?
 *
 * Importing a recording makes compositions that play it end to end (the seed/import comps).
 * Their silences, fillers and overlaps are the tape, not an edit's residue, so the cut-review
 * lint rules read only compositions someone has cut. The document carries no flag for that; the
 * number of audio clips stands in for it.
 */
import type { Tau } from "./types.js";

/** The fewest audio clips a composition has once it counts as cut. */
const MIN_CUT_CLIPS = 4;

/** True when the composition holding these clips has been cut, false for a seed/import comp.
 *  Only clips that cite media count: a spacer or a script clip is not a piece of the recording. */
export function isCutComp(taus: Tau[]): boolean {
  return taus.filter((t) => t.audioSegment?.mediaRefId).length >= MIN_CUT_CLIPS;
}
