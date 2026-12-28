/**
 * silence-row.ts — which planned gap a tau-silence row asks to trim (/edit/trim-silence).
 *
 * A row is priced on the document its lint ran on. An edit upstream since then moves every later
 * gap on the sequence clock, so another gap can sit at the times the row still shows. The row's
 * place on each track's own recording (`raw`, stamped at detection) is what no edit moves, so the
 * two are compared the way an ignore is matched to a row (finding-id.ts).
 */

import type { SilenceItem } from "../audio/silence-plan.js";
import { sequencesOf } from "../audio/sequence-of.js";
import type { ResolvedProject } from "../types.js";
import { sameFinding, type FindingProbe } from "./finding-id.js";
import { probeOf } from "./finding-stamp.js";
import type { GapRef } from "./routes.js";

/** The row as the request carries it. */
export type SilenceRowRef = GapRef;

/** The planned gap that is this row's. Throws, with the reason for the editor to show, when the
 *  row is out of date: its gap is gone, or it does not say where it sits on the tracks. */
export function plannedGapOf(project: ResolvedProject, items: readonly SilenceItem[], row: SilenceRowRef): SilenceItem {
  return gapFinder(project, items)(row);
}

/** The same for many rows of one plan. */
export function gapFinder(project: ResolvedProject, items: readonly SilenceItem[]): (row: SilenceRowRef) => SilenceItem {
  const sequences = sequencesOf(project);
  const all = items.map((it) => ({ it, probe: probeOf(sequences, "tau-silence", it) }));
  return (row) => {
    const want: FindingProbe = { rule: "tau-silence", ...row, raw: row.raw };
    const hit = all.find(({ probe }) => sameFinding(probe, want));
    if (!hit) throw new Error("that gap is no longer in the plan: the row is from before an edit that moved or changed it — reload the problems list and try again");
    if (hit.probe.raw && !row.raw) throw new Error("trim-silence: the row does not say where its gap is on the tracks, so it cannot be told from another gap at the same times — reload the problems list and try again");
    return hit.it;
  };
}
