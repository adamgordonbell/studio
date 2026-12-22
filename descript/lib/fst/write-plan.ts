/**
 * write-plan.ts — which edits a write makes, on the project as it is when its turn comes.
 *
 * In: the request, the project, and what else the plan reads (the log, the dismissals, the labels, the
 * audio's energy), all of it already fetched. Out: the edits and what their row is made from, or that
 * there is nothing to do; a request that cannot be met throws `NotPlanned`. Nothing here waits, applies
 * or records: the project planned on is the one the edits are applied to. `remove-pool` and `spread`
 * read the ignores and the labels from disk themselves.
 */
import { planSilence, buildWordTimingMap } from "../audio/silence-plan.js";
import type { EnergyMap } from "../audio/audio-energy.js";
import type { TrackName } from "../id-types.js";
import type { TileLabel } from "../labels.js";
import { pickCompByName } from "../pick-comp.js";
import { computeRemoveFillerEdits } from "../remove-fillers-edits.js";
import { computeResolveSliverEdits } from "../resolve-slivers-edits.js";
import { computeSpreadEdits, type SpreadPlan } from "../spread-edits.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import type { SilenceTile } from "./absorb.js";
import { buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactRangeEdits } from "./edits.js";
import { rawForFinding } from "./finding-id.js";
import { ignoredIn, type IgnoreEntry } from "./ignores.js";
import { newestRedoable, newestUndoable, REVERSED_IN_LOG, reversalRefusal, reversedIds, rowsInScope, type ActionEntry } from "./resolved.js";
import { editorRevertPlanOf } from "./revert-memo.js";
import type { LastWrite } from "./routes.js";
import { plannedGapOf } from "./silence-row.js";
import { SPED_WHY } from "./sped-clips.js";
import { editsSpedClip } from "./sped-writes.js";
import { opLabel, type OpLabel, type WriteRequest } from "./write-request.js";

/** What takes a while to work out and only some writes read. */
export interface SlowInputs {
  /** where each ref is silent, by its labels */
  tiles?: Record<string, SilenceTile[]>;
  mix?: EnergyMap | null;
}

export interface PlanInputs extends SlowInputs {
  projectId: string;
  project: ResolvedProject;
  /** the composition the write was made in, when it says */
  comp?: string;
  /** the project's whole action log */
  log: () => ActionEntry[];
  ignores: () => IgnoreEntry[];
  labelsFor: (track: TrackName) => TileLabel[] | null;
}

/** What the write did, in numbers, for the reader (`LastWrite`). */
export type WriteStats = Pick<LastWrite, "removed" | "seconds" | "spread" | "slivers" | "silence">;

export interface WritePlan {
  op: OpLabel;
  /** false: nothing to do, so nothing to apply, save or record */
  did: boolean;
  edits: Edit[];
  /** what the row is made from: the edits, less the re-joins of a reversal (editor-revert.ts) */
  rowEdits: Edit[];
  stats: WriteStats;
  /** the row this write reverses, and by which key */
  reversed?: ActionEntry;
  via?: "undo" | "redo";
  spread?: SpreadPlan;
  /** harmless silences to dismiss, as the panel's Ignore does */
  dismiss: IgnoreEntry[];
}

/** An undo with no row to reverse: the last write may be from before the log recorded what a write did,
 *  and then the document before it is all there is. */
export interface SnapshotUndo {
  op: OpLabel;
  snapshot: true;
}

/** The write cannot be made, and says why. `op`: the write's name as far as it was known. */
export class NotPlanned extends Error {
  constructor(
    message: string,
    readonly op: OpLabel,
  ) {
    super(message);
  }
}

/** Which slow input the write reads: fetched before its plan, never during it. */
export function slowInputOf(r: WriteRequest): keyof SlowInputs | null {
  return r.kind === "resolve-slivers" ? "tiles" : r.kind === "trim-silence" ? "mix" : null;
}

export function planWrite(r: WriteRequest, at: PlanInputs): WritePlan | SnapshotUndo {
  const p = planned(r, at);
  if (!("snapshot" in p) && editsSpedClip(r, p.edits, at.project, at.comp)) throw new NotPlanned(SPED_WHY, p.op);
  return p;
}

function planned(r: WriteRequest, at: PlanInputs): WritePlan | SnapshotUndo {
  const { project } = at;
  const op = opLabel(r);
  const plan = (edits: Edit[], stats: WriteStats = {}, more: Partial<WritePlan> = {}): WritePlan => ({ op, did: true, edits, rowEdits: edits, stats, dismiss: [], ...more });
  /** A sweep over whatever is there: with nothing there, nothing is done. */
  const sweep = (edits: Edit[], stats: WriteStats, dismiss: IgnoreEntry[] = []) => plan(edits, stats, { did: edits.length > 0, dismiss });
  switch (r.kind) {
    case "undo":
    case "redo": {
      const log = rowsInScope(at.log(), project.scope);
      const target = r.kind === "undo" ? newestUndoable(log) : newestRedoable(log);
      if (target) return reversal(r.kind, target, log, project, op);
      // Not over twins: the last write may have been made in the other one. A redo has nothing before the
      // log to go back to: it reverses an undo the log itself recorded.
      return r.kind === "undo" && !project.scope ? { op, snapshot: true } : sweep([], {});
    }
    case "revert": {
      const all = at.log();
      const log = rowsInScope(all, project.scope);
      const target = log.find((x) => x.id === r.id);
      if (!target)
        throw new NotPlanned(
          all.some((x) => x.id === r.id)
            ? "revert: that row was made in the other sequence over these recordings — open a composition that plays it to revert it"
            : "revert: entry not found (log rotated since?)",
          op,
        );
      // a row the log says is undone: the document may still allow it, a second time
      if (target.id && reversedIds(log).has(target.id)) throw new NotPlanned(reversalRefusal("revert", target, REVERSED_IN_LOG), `revert:${target.op}`);
      return reversal("revert", target, log, project, `revert:${target.op}`);
    }
    case "remove-pool": {
      const { edits, stats } = computeRemoveFillerEdits(project, { compositionName: r.comp, projectId: at.projectId, pool: r.pool, conf: r.conf });
      return sweep(edits, { removed: stats.covered, seconds: stats.timeSaved });
    }
    case "spread": {
      const { edits, stats } = computeSpreadEdits(project, r.spread);
      const { pFirst, pSecond, d } = stats.plan;
      return plan(edits, { seconds: d, spread: { pFirst, pSecond, d } }, { spread: stats.plan });
    }
    case "delete-range":
      return plan(buildCompRangeDeleteEdits(project, r.range));
    case "silence-range":
      return plan(buildTrackRedactRangeEdits(project, r.range).edits);
    case "resolve-slivers": {
      const { edits, stats, keeps } = computeResolveSliverEdits(project, {
        compositionName: r.comp,
        tiles: at.tiles ?? {},
        // the panel's own identity of a dismissed row, and its verdict on a piece of a pause
        isIgnored: ignoredIn(project, "tau-suspect-sliver", at.ignores()),
        labelsFor: at.labelsFor,
      });
      const { absorbed, deleted, kept, listen } = stats;
      return sweep(
        edits,
        { slivers: { absorbed, deleted, kept, listen } },
        keeps.map((k) => ({ ...k, raw: rawForFinding(project, k.rule, k.s0, k.s1), comp: r.comp })),
      );
    }
    case "trim-silence": {
      if (!at.mix) throw new NotPlanned("trim-silence: no energy for this project", op);
      const comp = pickCompByName(project.compositions, r.comp);
      if (!comp) throw new NotPlanned(`trim-silence: no composition "${r.comp}"`, op);
      const all = planSilence(comp.taus, at.mix, buildWordTimingMap(project), { isIgnored: ignoredIn(project, "tau-silence", at.ignores()) });
      if (r.s0 == null || r.s1 == null) return sweep(all.edits, { silence: { applied: all.items.filter((it) => !it.ignored).length, saved: all.saved } });
      const one = plannedGapOf(project, all.items, { s0: r.s0, s1: r.s1, run: r.run, raw: r.raw });
      return sweep(one.edits, { silence: { applied: 1, saved: one.saved } });
    }
    case "edit":
      return plan(buildFstEdits(project, r.edit));
  }
}

/** The plan that reverses `target`. One that cannot be reversed is refused with the row it was, and never
 *  answered with the snapshot: its top is the last write, which may be another row (a second ⌘Z once
 *  redid the first). */
function reversal(kind: "undo" | "redo" | "revert", target: ActionEntry, log: ActionEntry[], project: ResolvedProject, refusedAs: OpLabel): WritePlan {
  const p = editorRevertPlanOf(project, target, log);
  if (!p.ok) throw new NotPlanned(reversalRefusal(kind, target, p.reason), refusedAs);
  return { op: `revert:${target.op}`, did: true, edits: p.edits, rowEdits: p.laneEdits, stats: {}, reversed: target, ...(kind === "revert" ? {} : { via: kind }), dismiss: [] };
}
