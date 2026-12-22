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
 * ANCHORS ONCE, NOT PER SCRAP. Planning reads clips, never markers or cards, and the callers
 * apply the returned edit list to the original project in one ordinary call (which saves and
 * re-places anchors once). So the per-scrap applies are an anchor batch (applyEdits
 * `anchorsLater`): the save/re-place that was half of each scrap's cost is skipped. `settle`
 * closes the batch on the loop's own document, for a caller (or a test) that reads it.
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
import type { RefT } from "./clock-types.js";
import type { ResolvedProject } from "./types.js";
import type { Edit } from "./store/types.js";
import type { SilenceTile } from "./fst/absorb.js";
import { planSliver, type SliverAction } from "./fst/sliver-plan.js";
import { buildAbsorbSliverEdits, buildRemoveTausEdits } from "./fst/edits.js";
import { beginAnchorBatch } from "./store/anchors.js";
import { applyEdits } from "./store/apply-edits.js";
import { compViews } from "./lint/comp-view.js";
import { computeSlivers, SLIVER_MAX } from "./lint/rules/tau-suspect-sliver.js";
import { pauseJudge } from "./pause-piece.js";
import { sceneClocks } from "./audio/track-clock.js";
import type { TileLabel } from "./labels.js";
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
  text: string;
}

export function computeResolveSliverEdits(
  project: ResolvedProject,
  opts: {
    compositionName?: string;
    tiles: Readonly<Record<string, readonly SilenceTile[]>>;
    /** A sliver the editor already dismissed (FST Ignore = "keep this one"): left alone. */
    isIgnored?: (srcStart: number, srcEnd: number) => boolean;
    /** A track's word labels (null when it has none), for the rule's pause verdict. */
    labelsFor?: (name: TrackName) => TileLabel[] | null;
    /** Test seam: pair every word with its timing after each scrap, as this pass used to.
     *  The edit list must be the same either way (test/resolve-slivers-batch.test.ts). */
    eagerWords?: boolean;
    /** Test seam: save and re-place anchors on every scrap's apply, as this pass used to.
     *  Same edit list either way (test/range-delete.test.ts). */
    eagerAnchors?: boolean;
    /** Re-place the anchors on the returned `project` (the loop's document): without it the
     *  loop document's markers/cards are left where they were, fine for planning only. */
    settle?: boolean;
  },
): { edits: Edit[]; stats: ResolveSliversStats; keeps: SliverKeep[]; project: ResolvedProject } {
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
  if (!rc) return { edits: [], stats, keeps, project };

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
    if (d.compName !== compositionName) return false;
    if (d.durationS >= SLIVER_MAX) return false;
    return !(opts.isIgnored && d.srcStart != null && d.srcEnd != null && opts.isIgnored(d.srcStart, d.srcEnd));
  });
  stats.slivers = findings.length;
  if (findings.length === 0) return { edits: [], stats, keeps, project };

  const all: Edit[] = [];
  const toDelete: string[] = [];
  let cur = project;
  const lazyWords = !opts.eagerWords;
  const anchors = opts.eagerAnchors ? undefined : beginAnchorBatch(project);
  const note = (time: number | undefined, action: SliverAction, why: string) => {
    if (stats.sample.length < 12) stats.sample.push({ time: formatTime(time ?? 0), action, why });
  };
  for (const f of findings) {
    const d = f.data;
    const live = cur.compositions.find((c) => c.composition.name === compositionName);
    if (!live) break;
    const plan = d.tauId ? planSliver(live.composition.timeline.superTau.taus, d.tauId, opts.tiles, d) : null;
    if (!plan) { stats.listen++; continue; }
    if (plan.action === "absorb" && plan.absorb) {
      const offer = plan.absorb;
      try {
        const edits = buildAbsorbSliverEdits(cur, {
          op: "absorb", comp: compositionName, sliverTauId: d.tauId, tauId: offer.tauId, edge: offer.edge, toSrcTime: offer.toSrcTime,
        });
        cur = applyEdits(cur, edits, { share: true, lazyWords, anchorsLater: !!anchors });
        all.push(...edits);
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
      else if (d.srcStart != null && d.srcEnd != null) keeps.push({ rule: "tau-suspect-sliver", s0: d.srcStart, s1: d.srcEnd, text: findingText(f) });
      stats.kept++;
      note(d.compTime, "keep", plan.why);
    } else {
      stats.listen++;
      note(d.compTime, "listen", plan.why);
    }
  }
  if (toDelete.length > 0) all.push(...buildRemoveTausEdits(cur, { op: "remove-taus", comp: compositionName, tauIds: toDelete }));
  if (anchors && opts.settle && cur !== project) cur = applyEdits(cur, [], { share: true, lazyWords, anchorBatch: anchors });
  return { edits: all, stats, keeps, project: cur };
}
