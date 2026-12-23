/**
 * silence-row.ts — which planned gap a tau-silence row asks to trim (/edit/trim-silence).
 *
 * A row is priced on the document its lint ran on. An edit upstream since then moves every later
 * gap on the sequence clock, so another gap can sit at the times the row still shows. The row's
 * place on each track's own recording (`raw`, stamped at detection) is what no edit moves, so the
 * two are compared the way an ignore is matched to a row (finding-id.ts).
 */

import type { SilenceItem } from "../audio/silence-plan.js";
import { sceneClocks } from "../audio/track-clock.js";
import { asSeq } from "../clock-types.js";
import type { ResolvedProject } from "../types.js";
import { probeOfRow, sameFinding, type FindingProbe } from "./finding-id.js";
import { placeAt, type Place } from "../place.js";

/** The row as the request carries it. */
export interface SilenceRowRef {
  s0: number;
  s1: number;
  run?: [number, number];
  raw?: Place;
}

/** The planned gap that is this row's. Throws, with the reason for the editor to show, when the
 *  row is out of date: its gap is gone, or it does not say where it sits on the tracks. */
export function plannedGapOf(project: ResolvedProject, items: readonly SilenceItem[], row: SilenceRowRef): SilenceItem {
  const clocks = sceneClocks(project);
  const want: FindingProbe = { rule: "tau-silence", ...row, raw: row.raw };
  for (const it of items) {
    const raw = placeAt(clocks, asSeq(it.srcStart), asSeq(it.srcEnd));
    const probe = probeOfRow({ rule: "tau-silence", srcStart: it.srcStart, srcEnd: it.srcEnd, runStart: it.run?.[0], runEnd: it.run?.[1], raw });
    if (!probe || !sameFinding(probe, want)) continue;
    if (raw && !row.raw) throw new Error("trim-silence: the row does not say where its gap is on the tracks, so it cannot be told from another gap at the same times — reload the problems list and try again");
    return it;
  }
  throw new Error("that gap is no longer in the plan: the row is from before an edit that moved or changed it — reload the problems list and try again");
}
