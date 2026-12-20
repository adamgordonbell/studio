/**
 * fst/undo-rows.ts — undo a set of action-log rows against a project in memory: the engine of
 * `descript revert` (cli/revert.ts) and of `descript fix-run`'s undo of a fix that made the
 * episode worse (lib/fst/fix-run.ts). Saving, and the refusals that need the project's commit
 * log (a composition rebuilt since, a build on top), stay with the caller: it passes them in
 * as `refuse`.
 *
 * Rows are undone newest first (a later row of a run may sit on top of an earlier one), each
 * through `computeRevert` against the document as it is by then. A track silence's undo is
 * clip edits plus "rebuild the sequence's transcript"; a run is hundreds of rows, so the clip
 * edits are applied as they come, the clips the silences split are joined again, and the
 * rebuild is done once at the end, partial, against each sequence's words as they stood
 * before the first deferred edit (the spread pass batches the same way,
 * lib/spread-crosstalk-edits.ts). Any other shape of undo is applied whole, after the
 * rebuilds owed so far. A composition cut's undo is followed by the join of the pieces into the
 * clip its row recorded (`rejoinCompEdits`, as the editor's undo does). That is the batched
 * undo the exactness tests prove (test/revert-exact.test.ts, test/undo-comp-cut-exact.test.ts).
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { partialRebuildBase } from "../store/sequence-alignment.js";
import { computeRevert, rejoinRestoredEdits } from "./revert.js";
import { attachSourceAnchors, computeAppliedLanes, computeInverseEdits } from "./action-log.js";
import { buildActionRow, type ActionEntry } from "./resolved.js";
import { rejoinCompEdits, rejoinEdits, restoredCompBands } from "./rejoin.js";
import { pinnedTauIds, recordedHosts } from "./editor-revert.js";

export interface UndoRowsOptions {
  /** ids of the rows still in effect (liveActions of the log): any other row is refused as already undone */
  live: Set<string | undefined>;
  /** a caller's own refusal for a row (the commit-log checks of cli/revert.ts); null lets it through */
  refuse?: (row: ActionEntry) => string | null;
  /** apply each row's undo whole instead of batching the sequence rebuild (`--no-batch`) */
  noBatch?: boolean;
  /** the reverting rows' timestamp (one per command) */
  at?: string;
  /** The whole action log. When given, the join after a track silence's undo reaches as far as
   *  the clips other rows recorded, and leaves split a clip piece that a row NOT being undone
   *  names by id (a merge's stored inverse, a spread's spacers), as the editor's undo does
   *  (lib/fst/editor-revert.ts): that row stays revertible. */
  log?: ActionEntry[];
}

export interface UndoRowsResult {
  project: ResolvedProject;
  /** each undone row, with the reverting row to record for it */
  done: { row: ActionEntry; entry: ActionEntry }[];
  refused: { row: ActionEntry; why: string }[];
}

/** Undo `chosen` (in log order, oldest first; they are undone newest first) on `start`. Pure
 *  apart from the ids the reverting rows are minted with. */
export function undoRows(start: ResolvedProject, chosen: ActionEntry[], opts: UndoRowsOptions): UndoRowsResult {
  let project = start;
  const done: UndoRowsResult["done"] = [];
  const refused: UndoRowsResult["refused"] = [];
  const at = opts.at ?? new Date().toISOString();
  const owed = new Map<string, Edit>();
  // What the owed rebuild compares against: each sequence's words as they stood BEFORE the
  // first deferred clip edit. The rebuild re-merges only where the tracks changed since its
  // base; taken after the edits it would see no change and write the stale combined text
  // straight back (the words a silencing pass removed stayed out of the transcript after it
  // was undone).
  let bases: Map<string, ReturnType<typeof partialRebuildBase>> | null = null;
  let restoredBands: Parameters<typeof rejoinRestoredEdits>[1] = [];
  const undoing = new Set(chosen.map((r) => r.id));
  const joinOpts = opts.log
    ? { hosts: recordedHosts(opts.log), pinned: pinnedTauIds(opts.log.filter((e) => !undoing.has(e.id))) }
    : null;
  const settle = (p: ResolvedProject): ResolvedProject => {
    if (owed.size === 0) return p;
    // join the clips the silences had split, so the rebuild sees the track as it was laid out
    const rejoin = opts.log ? rejoinEdits(p, restoredBands, joinOpts!) : rejoinRestoredEdits(p, restoredBands);
    const joined = rejoin.length ? applyEdits(p, rejoin, { rebuildLater: true }) : p;
    const out = applyEdits(joined, [...owed.values()], { rebuildBases: bases ?? undefined });
    owed.clear();
    bases = null;
    restoredBands = [];
    return out;
  };
  for (const row of [...chosen].reverse()) {
    if (!row.id || !opts.live.has(row.id)) {
      refused.push({ row, why: row.id ? "already undone" : "recorded before rows had ids" });
      continue;
    }
    const own = opts.refuse?.(row);
    if (own) {
      refused.push({ row, why: own });
      continue;
    }
    const plan = computeRevert(project, row);
    if (!plan.ok) {
      refused.push({ row, why: plan.reason });
      continue;
    }
    if (plan.edits.length === 0) {
      refused.push({ row, why: "nothing left to undo" });
      continue;
    }
    const pre = project;
    try {
      const rebuilds = plan.edits.filter((e) => e.type === "rebuildSequenceAlignment");
      const rest = plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment");
      if (!opts.noBatch && rebuilds.length > 0 && rest.every((e) => e.type === "replaceTau")) {
        bases ??= new Map(pre.sequences.map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)] as const));
        // one rebuild per sequence for the batch, carrying every row's stored trailing; rows are
        // undone newest first, so an older row's record (nearer the original text) wins
        for (const e of rebuilds) owed.set(e.sequenceMediaRefId, withStoredTrailing(owed.get(e.sequenceMediaRefId), e));
        project = applyEdits(pre, rest, { rebuildLater: true });
        for (const lane of row.applied ?? []) if (lane.kind === "silence" && lane.track) restoredBands.push({ refId: lane.refId, bands: lane.bands, host: lane.host, clip: lane.clip });
      } else {
        project = applyEdits(settle(pre), plan.edits, { share: true });
      }
      // a composition cut's pieces, joined into the clip the row recorded (as the editor's undo
      // does); without the log nobody can say which pieces another row names, so none are
      const cutJoins = joinOpts ? rejoinCompEdits(project, restoredCompBands(row.applied), { pinned: joinOpts.pinned }) : [];
      if (cutJoins.length) project = applyEdits(project, cutJoins, { share: true, rebuildLater: owed.size > 0 });
    } catch (e) {
      refused.push({ row, why: `could not be applied: ${(e as Error).message}` });
      continue;
    }
    // the reverting row, shaped as FST writes it, so History shows the pair and can redo it
    const lanes = computeAppliedLanes(pre, plan.edits);
    attachSourceAnchors(pre, lanes);
    const inverse = lanes.length === 0 ? computeInverseEdits(pre, plan.edits) : [];
    const entry = buildActionRow({ op: `revert:${row.op}`, at, lanes, comp: row.comp, spread: row.spreadRedo }, null, {
      ...(inverse.length ? { inverse } : {}),
      ...(row.spread ? { spreadRedo: row.spread } : {}),
      reverts: row.id,
    });
    done.push({ row, entry });
  }
  return { project: settle(project), done, refused };
}

type Rebuild = Extract<Edit, { type: "rebuildSequenceAlignment" }>;
/** `next` (the rebuild of the row being undone now, older than the rows already owed) with the
 *  stored trailing and surroundings of both, `next`'s winning: per word for the trailing; the
 *  surroundings are applied in order, so `next`'s last. */
function withStoredTrailing(owed: Edit | undefined, next: Rebuild): Rebuild {
  if (owed?.type !== "rebuildSequenceAlignment") return next;
  const was = owed.storedTrailing ?? [];
  const around = [...(owed.storedAround ?? []), ...(next.storedAround ?? [])];
  const byWord = new Map([...was, ...(next.storedTrailing ?? [])].map((p) => [p.at, p]));
  return { ...next, ...(byWord.size ? { storedTrailing: [...byWord.values()] } : {}), ...(around.length ? { storedAround: around } : {}) };
}
