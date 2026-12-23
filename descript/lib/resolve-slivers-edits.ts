/**
 * resolve-slivers-edits.ts — the batch form of the sliver resolves: one pass over a
 * composition's tau-suspect-sliver findings, each one handled the way its plan says
 * (lib/fst/sliver-plan.ts): absorbed, deleted, dismissed as harmless, or left to listen to.
 *
 * WHY BATCHING IS SAFE HERE, when it is not for fillers: the plan is the whole judgement and
 * each verdict is conservative by construction — absorb only under both silence gates, delete
 * only an orphan stub under 50ms (what the user's trim gesture already meant), keep only
 * labelled silence, and everything else goes to the ear queue untouched. No conf band, no pool.
 *
 * ABSORBS ONE PASS, RE-DERIVED PER SLIVER. Each absorb is (grow a neighbour, drop the sliver),
 * and two slivers can be adjacent — the second one's neighbour is the first one's grown clip.
 * So absorbs are built against a document re-derived after each accepted one, not planned up
 * front against the original geometry (two replaceTaus addressing the same tau is exactly the
 * failure buildCompCutBatchEdits documents for multi-band strikes). The plan is re-taken on the
 * live document for the same reason. Deletes go last, by id, in one batch.
 *
 * ONE BATCH. The scraps are parts of one batch (lib/store/txn.ts), each planned on the sketch the
 * ones before it left; the callers apply the returned edit list to the project they gave.
 *
 * KEEPS ARE NOT EDITS. They come back as `keeps` (rule + source span) for the caller to record
 * as dismissals in the FST ignore store, so they leave the open list but stay reviewable. A
 * keep the rule already files as a piece of a pause (`pause: true`, lib/pause-piece.ts) needs
 * no dismissal — the panel already shows it as info — so it is counted, not returned. Given
 * `labelsFor`, the rule's verdict is taken here the same way the lint takes it; without it
 * there is no verdict and every keep is dismissed, as before.
 *
 * SLIVERS ONLY. The rule also reports wordless clips of SLIVER_MAX and longer that fail the
 * pause tests; those are for an ear, not this batch, and are left out of it.
 */

import { findingText } from "./lint/finding-time.js";
import { compositionOf } from "./lint/subject.js";
import type { RefT } from "./clock-types.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import type { LabelsByRef } from "./label-lift.js";
import { planSliver, type SliverAction } from "./fst/sliver-plan.js";
import { buildAbsorbSliverEdits, buildRemoveTausEdits } from "./fst/edits.js";
import { begin } from "./store/txn.js";
import { compViews } from "./lint/comp-view.js";
import { computeSlivers } from "./lint/rules/tau-suspect-sliver.js";
import { pauseJudge, SLIVER_MAX } from "./pause-piece.js";
import { sceneClocks } from "./audio/track-clock.js";
import type { Labeling } from "./labels.js";
import type { TrackName } from "./id-types.js";
import { formatTime } from "./utils.js";
import { requireComposition } from "./pick-comp.js";

export interface ResolveSliversStats {
  compositionName: string;
  /** open sliver findings in this composition */
  slivers: number;
  /** absorbed into a neighbour (length unchanged) */
  absorbed: number;
  bySide: { prev: number; next: number };
  /** total comp time moved into neighbours (which is also the length NOT lost) */
  secondsPreserved: number;
  /** orphan trim stubs removed */
  deleted: number;
  secondsDeleted: number;
  /** silence left in place: dismissed, or already info as a piece of a pause */
  kept: number;
  /** of `kept`, pieces of a pause: no dismissal written */
  pauses: number;
  /** left in the lint for an ear */
  listen: number;
  sample: { time: string; action: SliverAction; why: string }[];
}

/** A dismissal to record for a `keep` (the ignore store's identity: rule + source span). */
export interface SliverKeep {
  rule: "tau-suspect-sliver";
  /** The finding's span, on the clock its rule files on (finding-id.ts). */
  s0: RefT;
  s1: RefT;
  /** The clip's media ref: what those are times on. */
  refId: string | undefined;
  text: string;
}

export function computeResolveSliverEdits(
  project: ResolvedProject,
  opts: {
    compositionName?: string;
    tiles: LabelsByRef;
    /** A sliver the editor already dismissed (FST Ignore = "keep this one"): left alone. */
    isIgnored?: (sliver: { tauId: string; srcStart: number; srcEnd: number }) => boolean;
    /** A track's labels (null when it has none), for the rule's pause verdict. */
    labelsFor?: (name: TrackName) => Labeling | null;
  },
): { edits: Edit[]; stats: ResolveSliversStats; keeps: SliverKeep[] } {
  const comps = project.compositions;
  const rc = opts.compositionName
    ? requireComposition(comps, opts.compositionName)
    : comps[0];
  const compositionName = rc?.composition.name ?? opts.compositionName ?? "?";
  const stats: ResolveSliversStats = {
    compositionName, slivers: 0, absorbed: 0, bySide: { prev: 0, next: 0 }, secondsPreserved: 0,
    deleted: 0, secondsDeleted: 0, kept: 0, pauses: 0, listen: 0, sample: [],
  };
  const keeps: SliverKeep[] = [];
  if (!rc) return { edits: [], stats, keeps };

  // The rule is the single definition of "sliver" — re-deriving the geometry here would be a
  // second one, free to drift. Filter its findings to this composition.
  const labelsFor = opts.labelsFor;
  const judge = labelsFor
    ? () => {
        try {
          return pauseJudge(project, sceneClocks(project), labelsFor);
        } catch {
          return undefined;
        }
      }
    : undefined;
  const findings = computeSlivers(compViews(project.doc), judge).filter((i) => {
    const d = i.data;
    if (compositionOf(i.subject) !== rc.composition.id) return false;
    if (d.durationS >= SLIVER_MAX) return false;
    return !opts.isIgnored?.(d);
  });
  stats.slivers = findings.length;
  if (findings.length === 0) return { edits: [], stats, keeps };

  const toDelete: string[] = [];
  let batch = begin(project);
  const note = (time: number | undefined, action: SliverAction, why: string) => {
    if (stats.sample.length < 12) stats.sample.push({ time: formatTime(time ?? 0), action, why });
  };
  for (const f of findings) {
    const d = f.data;
    const live = batch.sketch.compositions.find((c) => c.composition.id === rc.composition.id);
    if (!live) break;
    const plan = d.tauId ? planSliver(live.composition.timeline.superTau.taus, d.tauId, opts.tiles, d) : null;
    if (!plan) { stats.listen++; continue; }
    if (plan.action === "absorb" && plan.absorb) {
      const offer = plan.absorb;
      try {
        const next = batch.run(buildAbsorbSliverEdits(batch.sketch, {
          op: "absorb", comp: compositionName, sliverTauId: d.tauId, tauId: offer.tauId, edge: offer.edge, toSrcTime: offer.toSrcTime,
        }));
        void next.sketch; // throws here, for this one, if it cannot be done
        batch = next;
      } catch {
        // A neighbour an earlier absorb in this same pass already consumed, or a bound the
        // grown geometry no longer permits. Left for the ear rather than guessed at.
        stats.listen++;
        continue;
      }
      stats.absorbed++;
      stats.bySide[offer.side]++;
      stats.secondsPreserved += offer.gainS;
      note(d.compTime, "absorb", plan.why);
    } else if (plan.action === "delete") {
      toDelete.push(d.tauId);
      stats.deleted++;
      stats.secondsDeleted += d.durationS ?? 0;
      note(d.compTime, "delete", plan.why);
    } else if (plan.action === "keep") {
      if (d.pause === true) stats.pauses++;
      else if (d.srcStart != null && d.srcEnd != null) keeps.push({ rule: "tau-suspect-sliver", s0: d.srcStart, s1: d.srcEnd, refId: rc.taus.find((t) => t.id === d.tauId)?.audioSegment?.mediaRefId, text: findingText(f) });
      stats.kept++;
      note(d.compTime, "keep", plan.why);
    } else {
      stats.listen++;
      note(d.compTime, "listen", plan.why);
    }
  }
  const deletes = toDelete.length > 0 ? buildRemoveTausEdits(batch.sketch, { op: "remove-taus", comp: compositionName, tauIds: toDelete }) : [];
  return { edits: [...batch.edits, ...deletes], stats, keeps };
}
