/**
 * Trim silence to a fixpoint.
 *
 * One trim plan on a long bed under-cuts: the local threshold's lower clamp is the rendered
 * track's 5th percentile + 9.5 dB, and when the quietest 5% IS the bed that line sits inside
 * the bed's own spread, so half of it reads as sound until enough is cut that the percentile
 * drops (one video's intro needed three runs by hand, 2026-09-25). So: re-plan on the edited
 * timeline until a pass saves under `convergedS`.
 *
 * The converged pass is APPLIED, then the loop stops. The first version broke before applying
 * it, so a project whose only remaining silence summed to 0.9 s reported "no changes" and kept
 * the silence (2026-09-26).
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { TrimStats } from "./trim-silence.js";

export const TRIM_MAX_PASSES = 5;
export const TRIM_CONVERGED_S = 1.0;

export interface TrimFixpointOpts {
  /** Plan one pass against the current timeline. */
  plan: (project: ResolvedProject) => Promise<{ edits: Edit[]; stats: TrimStats }>;
  /** Apply a pass's edits, returning the new project. */
  apply: (project: ResolvedProject, edits: Edit[]) => ResolvedProject;
  /** Called before each pass is applied, with that pass's PRE-state — history rows are built
   *  per pass against it so the action log stays reversible. */
  onPass?: (preState: ResolvedProject, edits: Edit[], stats: TrimStats, pass: number) => void;
  maxPasses?: number;
  convergedS?: number;
  log?: (line: string) => void;
}

export interface TrimFixpointResult {
  project: ResolvedProject;
  /** Summed over the applied passes (see sumTrimStats); the plan's stats when nothing was applied. */
  stats: TrimStats;
  passes: number;
}

export async function trimSilenceToFixpoint(
  project: ResolvedProject,
  opts: TrimFixpointOpts,
): Promise<TrimFixpointResult> {
  const maxPasses = opts.maxPasses ?? TRIM_MAX_PASSES;
  const convergedS = opts.convergedS ?? TRIM_CONVERGED_S;
  const log = opts.log ?? (() => {});
  let cur = project;
  let passes = 0;
  let saved = 0;   // by the last pass
  let total: TrimStats | undefined;
  let plan = await opts.plan(cur);
  for (let pass = 1; pass <= maxPasses; pass++) {
    if (pass > 1)
      log(
        `trim pass ${pass} (previous pass saved ${saved.toFixed(1)}s; re-planning on the edited timeline)`,
      );
    if (pass > 1) plan = await opts.plan(cur);
    const { edits, stats } = plan;
    saved = stats.totalTimeSaved;
    if (edits.length === 0) break;
    opts.onPass?.(cur, edits, stats, pass);
    cur = opts.apply(cur, edits);
    passes++;
    total = total ? sumTrimStats(total, stats) : stats;
    if (stats.totalTimeSaved < convergedS) break; // converged — applied, now stop
  }
  const stats = total ?? plan.stats;
  if (passes > 1) log(`trim: ${passes} passes, ${stats.totalTimeSaved.toFixed(1)}s saved in total`);
  return { project: cur, stats, passes };
}

/** Stats of two consecutive passes as one: the "before" fields (tau counts, rendered duration)
 *  come from the first, the "after" count from the second, and everything counted — regions,
 *  silence, edits, time saved, test spots — is added. */
export function sumTrimStats(first: TrimStats, next: TrimStats): TrimStats {
  return {
    compositionName: first.compositionName,
    totalTaus: first.totalTaus,
    audioTaus: first.audioTaus,
    renderedDuration: first.renderedDuration,
    silentRegions: first.silentRegions + next.silentRegions,
    totalSilence: first.totalSilence + next.totalSilence,
    edits: {
      shrinks: first.edits.shrinks + next.edits.shrinks,
      splits: first.edits.splits + next.edits.splits,
      removes: first.edits.removes + next.edits.removes,
    },
    tausAfter: next.tausAfter,
    totalTimeSaved: first.totalTimeSaved + next.totalTimeSaved,
    testSpots: [...first.testSpots, ...next.testSpots],
  };
}
