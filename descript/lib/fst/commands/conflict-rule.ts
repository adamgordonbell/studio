/**
 * commands/conflict-rule.ts — two people changed the same audio, neither knowing of the other's edit: are both
 * made, or is the second a conflict that somebody has to look at?
 *
 *   in      the two deeds
 *   out     "both" or "conflict"
 *   owns    the answer, and nothing else does: to change the rule, change `whenUnaware`
 *   not     edits that cannot both be made at all, whatever is wanted (locate.ts), or whether one knew of the
 *           other (log.ts)
 *
 * NOT YET DECIDED by Adam. As it stands: two silences that overlap are both made, and leave silent what
 * either asked for; a silence and a restore over the same words are a conflict.
 */
import { shareTape, type Deed } from "./command.js";

export function whenUnaware(second: Deed, first: Deed): "both" | "conflict" {
  if (!shareTape(second, first)) return "both";
  // made one after the other, the second would undo part of the first without a word
  if (wantsHeard(second) !== wantsHeard(first)) return "conflict";
  return "both";
}

/** Whether it is to have tape heard, or not heard. */
function wantsHeard(d: Deed): boolean {
  switch (d.kind) {
    case "cut":
    case "delete-range":
    case "silence": return false;
    case "restore": return true;
    case "trim": return d.way === "out";
    case "revert": return !wantsHeard(d.of);
  }
}
