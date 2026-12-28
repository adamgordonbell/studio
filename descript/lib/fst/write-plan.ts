/**
 * write-plan.ts — which edits a write makes, on the project as it is when its turn comes.
 *
 * In: the request, the project, and what else the plan reads (the log, the dismissals, the labels, the
 * audio's energy), all of it already fetched. Out: the edits and what their row is made from, or that
 * there is nothing to do; a request that cannot be met throws `NotPlanned`. Nothing here waits, applies
 * or records: the project planned on is the one the edits are applied to. `remove-pool` and `spread`
 * read the ignores and the labels from disk themselves.
 */
import { planChosen, planSilence, buildWordTimingMap } from "../audio/silence-plan.js";
import type { EnergyMap } from "../audio/audio-energy.js";
import type { TrackName } from "../id-types.js";
import type { Labeling } from "../labels.js";
import { applyCompEditPlan, describeCompEdits, planCompEdits } from "../comp-edits.js";
import type { TrackEnergy } from "../audio/resolve-energy.js";
import { repairProject } from "../mend.js";
import { pickCompByName } from "../pick-comp.js";
import { computeRemoveFillerEdits } from "../remove-fillers-edits.js";
import { computeResolveSliverEdits } from "../resolve-slivers-edits.js";
import { computeSpreadEdits, type SpreadPlan } from "../spread-edits.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import type { LabelsByRef } from "../label-lift.js";
import { buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactBatchEdits, buildTrackRedactRangeEdits, heardPart } from "./edits.js";
import { dismissalsOf, ignoredIn, type IgnoreEntry } from "./ignores.js";
import { liveActions, newestRedoable, newestUndoable, REVERSED_IN_LOG, reversalRefusal, reversedIds, rowsInScope, undoneWith, type ActionEntry } from "./resolved.js";
import { editorRevertPlanOf } from "./revert-memo.js";
import type { LastWrite } from "./routes.js";
import { gapFinder, plannedGapOf } from "./silence-row.js";
import { SPED_WHY } from "./sped-clips.js";
import { editsSpedClip } from "./sped-writes.js";
import { undoRows } from "./undo-rows.js";
import { holding, selfChecks } from "./runs.js";
import { describeSelfCheck, rowsOfRun } from "./run-check.js";
import type { AppliedWrite } from "./recorded-row.js";
import type { WritePart } from "./write-record.js";
import { opLabel, type OpLabel, type WriteRequest } from "./write-request.js";

/** What takes a while to work out and only some writes read. */
export interface SlowInputs {
  /** where each ref is silent, by its labels */
  tiles?: LabelsByRef;
  mix?: EnergyMap | null;
  /** how loud each track is */
  tracks?: readonly TrackEnergy[];
}

export interface PlanInputs extends SlowInputs {
  projectId: string;
  project: ResolvedProject;
  /** the composition the write was made in, when it says */
  comp?: string;
  /** the project's whole action log */
  log: () => ActionEntry[];
  ignores: () => IgnoreEntry[];
  labelsFor: (track: TrackName) => Labeling | null;
}

/** What the write did, in numbers, for the reader (`LastWrite`). */
export type WriteStats = Pick<LastWrite, "removed" | "seconds" | "spread" | "slivers" | "silence" | "mended" | "fillers" | "gaps" | "notUndone" | "report">;

export interface WritePlan {
  op: OpLabel;
  /** false: nothing to do, so nothing to apply, save or record */
  did: boolean;
  edits: Edit[];
  /** made already, one on another: `edits` are then all of theirs, and the last one's `after` is the document */
  steps?: AppliedWrite[];
  /** the edits are several of one list: each has rows of its own, under its own name */
  parts?: WritePart[];
  /** what the row is made from: the edits, less the re-joins of a reversal (editor-revert.ts) */
  rowEdits: Edit[];
  stats: WriteStats;
  /** the row this write reverses, and by which key */
  reversed?: ActionEntry;
  via?: "undo" | "redo";
  /** the rows of an undo of several, one for each it undid */
  rows?: ActionEntry[];
  spread?: SpreadPlan;
  /** it mends what the project had, or takes such a mend back: the project's own damage does not stop it, and
   *  nothing is mended with it */
  mends?: true;
  /** made as it is asked for or not at all: nothing is mended with it */
  asAsked?: true;
  /** harmless silences to dismiss, as the panel's Ignore does */
  dismiss: IgnoreEntry[];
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
  return r.kind === "resolve-slivers" ? "tiles" : r.kind === "trim-silence" ? "mix" : r.kind === "edit-comp" && r.specs.some((s) => s.op === "pause") ? "tracks" : null;
}

export function planWrite(r: WriteRequest, at: PlanInputs): WritePlan {
  const p = planned(r, at);
  if (editsSpedClip(r, p.edits, at.project, at.comp)) throw new NotPlanned(SPED_WHY, p.op);
  return p;
}

function planned(r: WriteRequest, at: PlanInputs): WritePlan {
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
      const together = target && undoneWith(log, target);
      if (together && together.length > 1) return severalUndone(together.map((e) => e.id ?? ""), log, project, op, r.kind);
      if (target) return reversal(r.kind, target, log, project, op);
      // Never the document before the last write in its place: that write may be a command's.
      return sweep([], {});
    }
    case "revert": {
      if (r.run !== undefined) {
        const log = rowsInScope(at.log(), project.scope), rows = holding(rowsOfRun(log, r.run)), live = new Set(liveActions(log).map((e) => e.id)), left = rows.filter((e) => live.has(e.id));
        if (rows.length === 0) throw new NotPlanned("revert: no such run in the log of this sequence", op);
        if (left.length === 0) throw new NotPlanned(`revert: ${REVERSED_IN_LOG}`, op);
        return severalUndone(left.map((e) => e.id ?? ""), log, project, op);
      }
      if (r.with) return severalUndone([r.id, ...r.with], rowsInScope(at.log(), project.scope), project, op);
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
      const { edits, stats } = computeRemoveFillerEdits(project, { compositionName: r.comp, projectId: at.projectId, pool: r.pool, conf: r.conf === "pool" ? undefined : r.conf });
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
    case "silence-fillers": {
      const spans = r.spans.map((s) => heardPart(project, s)), { edits, skipped } = buildTrackRedactBatchEdits(project, spans);
      if (skipped.length === spans.length) throw new NotPlanned(`silence-fillers: ${skipped[0].reason}`, op);
      const left = new Map(skipped.map((s) => [s.spec, s.reason]));
      return plan(edits, { fillers: spans.map((s) => { const why = left.get(s); return why === undefined ? {} : { left: why }; }) });
    }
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
        dismissalsOf(project, keeps, r.comp),
      );
    }
    case "trim-silence": {
      if (!at.mix) throw new NotPlanned("trim-silence: no energy for this project", op);
      const comp = pickCompByName(project.compositions, r.comp);
      if (!comp) throw new NotPlanned(`trim-silence: no composition "${r.comp}"`, op);
      const words = buildWordTimingMap(project), all = planSilence(comp.taus, at.mix, words, { isIgnored: ignoredIn(project, "tau-silence", at.ignores()) });
      if (r.gaps.scope === "all") return sweep(all.edits, { silence: { applied: all.items.filter((it) => !it.ignored).length, saved: all.saved } });
      if (r.gaps.scope === "list") {
        const find = gapFinder(project, all.items), left = new Map<number, string>();
        const asked = new Set(r.gaps.gaps.flatMap((g, i) => {
          try { return [find(g)]; } catch (e) { left.set(i, (e as Error).message); return []; }
        }));
        if (asked.size === 0) throw new NotPlanned(`trim-silence: ${left.get(0) ?? "no gap was named"}`, op);
        // planned together: two cuts of one clip are one edit of it
        const { edits, saved } = planChosen(comp.taus, at.mix, words, asked);
        return sweep(edits, { silence: { applied: asked.size, saved }, gaps: r.gaps.gaps.map((_, i) => { const why = left.get(i); return why === undefined ? {} : { left: why }; }) });
      }
      const one = plannedGapOf(project, all.items, r.gaps);
      return sweep(one.edits, { silence: { applied: 1, saved: one.saved } });
    }
    case "edit-comp": {
      // planned and applied as the command does when it saves to Descript itself (cli/edit-comp.ts): the two must leave the same document
      try {
        const list = planCompEdits(project, r.comp, r.specs, { byIndex: r.byIndex, energy: at.tracks }), { applied, project: last, touched } = applyCompEditPlan(project, list, { share: true });
        const steps = applied.map(({ pre, edits }, i) => ({ pre, edits, after: applied[i + 1]?.pre ?? last }));
        const parts = applied.map(({ pre, edits, step }) => ({ op: `edit-comp ${step.spec.op}`, comp: list.comp, pre, edits, ...(step.rowsAs ? { rowsAs: step.rowsAs } : {}) }));
        return plan(steps.flatMap((s) => s.edits), { report: describeCompEdits(list, { applied, project: last, touched }) }, { steps, parts, asAsked: true });
      } catch (e) {
        throw new NotPlanned(`${(e as Error).message}`, op);
      }
    }
    case "repair": {
      const r = repairProject(project);
      if (!r) throw new NotPlanned("repair: there is nothing here that a repair mends", op);
      return plan(r.edits, { mended: r.mended }, { mends: true });
    }
    case "edit":
      return plan(buildFstEdits(project, r.edit));
  }
}

/** Several rows undone as one write, newest first, each with a row of its own. One that cannot be is left, and said;
 *  for a key (`via`) it is all or nothing. Where that undoes a command's run and the text is not as it was before
 *  it, nothing is undone (run-check.ts). */
function severalUndone(ids: readonly string[], log: ActionEntry[], project: ResolvedProject, op: OpLabel, via?: "undo" | "redo"): WritePlan {
  const asked = new Set(ids), rows = log.filter((e) => e.id && asked.has(e.id));
  const u = undoRows(project, rows, { live: new Set(liveActions(log).map((e) => e.id)), log });
  const made = u.done.map(({ entry }) => (via ? { ...entry, via } : entry)), after = [...log, ...made];
  // the rows of one silence go together: the undo of the first took the others with it
  const live = new Set(liveActions(after).map((e) => e.id));
  const why = new Map(u.refused.map((x) => [x.row.id, x.why]));
  const notUndone = [...asked].filter((id) => live.has(id) || !rows.some((e) => e.id === id)).map((id) => ({ id, why: why.get(id) ?? "it is not in the log of this sequence" }));
  if (u.done.length === 0) throw new NotPlanned(`revert: ${u.refused[0]?.why ?? "no such row"}`, op);
  if (via && notUndone.length > 0) throw new NotPlanned(`${via}: ${notUndone.length} of ${asked.size} cannot be taken back: ${notUndone[0].why}`, op);
  const off = selfChecks(u.project, after, u.done, "").find((c) => c.check.status === "mismatch");
  if (off) throw new NotPlanned(`revert: the text would not be back as it was before the run (it was changed since): undo its rows one by one. ${describeSelfCheck(off.check)}`, op);
  const target = u.done[0].row, edits = u.steps.flatMap((s) => s.edits);
  return { op: `revert:${target.op}`, did: true, edits, rowEdits: edits, steps: u.steps, stats: notUndone.length ? { notUndone } : {}, reversed: target, rows: made, ...(via ? { via } : {}), dismiss: [] };
}

/** The plan that reverses `target`. One that cannot be reversed is refused with the row it was. */
function reversal(kind: "undo" | "redo" | "revert", target: ActionEntry, log: ActionEntry[], project: ResolvedProject, refusedAs: OpLabel): WritePlan {
  const p = editorRevertPlanOf(project, target, log);
  if (!p.ok) throw new NotPlanned(reversalRefusal(kind, target, p.reason), refusedAs);
  return { op: `revert:${target.op}`, did: true, edits: p.edits, rowEdits: p.laneEdits, stats: {}, reversed: target, ...(/^(?:revert:)*repair$/.test(target.op) ? { mends: true as const } : {}), ...(kind === "revert" ? {} : { via: kind }), dismiss: [] };
}
