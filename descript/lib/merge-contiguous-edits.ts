/**
 * merge-contiguous-edits.ts — the batch form of the `tau-contiguous-split` resolution.
 *
 * One clip stored as two: consecutive taus playing the same source forward with no gap,
 * produced by dragging clips together in the fold until the UI clamps them flush. Merging
 * them is LOSSLESS — the detector refuses any seam where a merge could change what plays
 * (mute, speed, gain, speaker) or move an anchor — so this is hygiene, not an edit.
 *
 * THREE CALLERS, ONE DETECTOR. The FST "Merge into 1" button (`/edit/merge`), `lint --fix`,
 * and this op all funnel into `contiguousRuns` + `buildMergeContiguousEdits`. The button
 * passes one run head; the other two pass none, meaning "every run in the timeline". The
 * builder re-derives each run's extent from the live document either way, so a run of six
 * collapses in ONE step rather than five pairwise passes.
 *
 * Composition taus only — track-scene tau ids are referenced by `alignmentSource`, so
 * merging one needs a `rebuildSequenceAlignment` this doesn't do. `computeContiguousSplits`
 * marks those findings `sequenceOnly`.
 */

import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import {
  anchoredTauIds,
  contiguousRuns,
  buildMergeContiguousEdits,
} from "./lint/rules/tau-contiguous-split.js";
import { requireComposition } from "./pick-comp.js";

export interface MergeContiguousStats {
  /** maximal runs collapsed */
  runs: number;
  /** taus that disappeared (sum of run lengths minus one per run) */
  tausRemoved: number;
  /** contiguous seams left alone, with why — mutes, speed changes, pinned taus */
  blocked: { comp: string; reason: string }[];
  /** per-composition breakdown, longest run first */
  perComp: { comp: string; runs: number; tausRemoved: number; longest: number }[];
}

/**
 * Collapse every mergeable contiguous run in the named composition — or in all of them
 * when `compositionName` is omitted.
 */
export function computeMergeContiguousEdits(
  project: ResolvedProject,
  options: { compositionName?: string } = {},
): { edits: Edit[]; stats: MergeContiguousStats } {
  const stats: MergeContiguousStats = { runs: 0, tausRemoved: 0, blocked: [], perComp: [] };
  const edits: Edit[] = [];

  const comps = options.compositionName
    ? [requireComposition(project.compositions, options.compositionName)]
    : project.compositions;

  for (const c of comps) {
    const name = c.composition.name ?? "?";
    const anchored = anchoredTauIds(c.composition.timeline);
    const { runs, blocked } = contiguousRuns(c.taus, anchored);
    for (const b of blocked) stats.blocked.push({ comp: name, reason: b.reason });
    if (runs.length === 0) continue;

    // No head filter: merge every run this timeline has. The builder re-scans and owns
    // the extents, so passing the heads back would be a no-op round trip.
    const compEdits = buildMergeContiguousEdits(c.taus, anchored);
    if (compEdits.length === 0) continue;
    edits.push(...compEdits);

    const removed = runs.reduce((n, r) => n + r.tauIds.length - 1, 0);
    stats.runs += runs.length;
    stats.tausRemoved += removed;
    stats.perComp.push({
      comp: name,
      runs: runs.length,
      tausRemoved: removed,
      longest: Math.max(...runs.map((r) => r.tauIds.length)),
    });
  }

  stats.perComp.sort((a, b) => b.longest - a.longest || b.runs - a.runs);
  return { edits, stats };
}
