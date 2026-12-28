/**
 * fst/undo-rows.ts — undo a set of action-log rows against a project in memory: the engine of
 * `descript revert` (cli/revert.ts) and of `descript fix-run`'s undo of a fix that made the
 * episode worse (lib/fst/fix-run.ts). Saving, and the refusals that need the project's commit
 * log (a composition rebuilt since, a build on top), stay with the caller: it passes them in
 * as `refuse`.
 *
 * Rows are undone newest first (a later row of a run may sit on top of an earlier one), each
 * through `computeRevert` against the document as it is by then. A run is hundreds of track
 * silences, each undone by clip edits plus "rebuild the sequence's transcript", so they are the parts
 * of one batch (lib/store/txn.ts): each planned on the sketch the ones before it left, the clips
 * the silences split joined again at the end, and one rebuild. Any other shape of undo is a batch of
 * its own. Its joins are the editor's (`joinsOf`). That is the undo the exactness tests prove
 * (test/undo-exact.test.ts).
 */

import type { ResolvedProject } from "../types.js";
import type { AppliedLane } from "./action-log.js";
import { begin, type Txn } from "../store/txn.js";
import { computeRevert } from "./revert.js";
import { reversingRow, type AppliedWrite } from "./recorded-row.js";
import { reversalOf, type ActionEntry } from "./resolved.js";
import { joinsOf } from "./rejoin.js";
import { joinOptions } from "./editor-revert.js";

export interface UndoRowsOptions {
  /** ids of the rows still in effect (liveActions of the log): any other row is refused as already undone */
  live: Set<string | undefined>;
  /** a caller's own refusal for a row (the commit-log checks of cli/revert.ts); null lets it through */
  refuse?: (row: ActionEntry) => string | null;
  /** apply each row's undo whole instead of batching the sequence rebuild (`--no-batch`) */
  noBatch?: boolean;
  /** the reverting rows' timestamp (one per command) */
  at?: string;
  /** The whole action log. The join after an undo reaches as far as the clips other rows
   *  recorded, and leaves split a clip piece that a row NOT being undone names by id (a merge's
   *  stored inverse, a spread's spacers): that row stays revertible. */
  log: ActionEntry[];
}

/** A row that silenced a track and did nothing else: any number of these are undone as one batch. */
export function onlySilenced(row: ActionEntry): boolean {
  const r = reversalOf(row);
  return r.by === "lanes" && r.lanes.every((l) => l.track !== undefined && l.kind === "silence");
}

export interface UndoRowsResult {
  /** worked out when it is first read */
  readonly project: ResolvedProject;
  /** the batches it took, one on another: the last one's `after` is `project` */
  readonly steps: AppliedWrite[];
  /** each undone row, with the reverting row to record for it */
  done: { row: ActionEntry; entry: ActionEntry }[];
  refused: { row: ActionEntry; why: string }[];
}

/** Undo `chosen` (in log order, oldest first; they are undone newest first) on `start`. Pure
 *  apart from the ids the reverting rows are minted with. */
export function undoRows(start: ResolvedProject, chosen: ActionEntry[], opts: UndoRowsOptions): UndoRowsResult {
  const done: UndoRowsResult["done"] = [];
  const refused: UndoRowsResult["refused"] = [];
  const at = opts.at ?? new Date().toISOString();
  const join = joinOptions(opts.log, chosen);
  const steps: AppliedWrite[] = [];
  let from = start, batch = begin(start);
  /** the silences the batch has undone, whose clips are still in pieces */
  let undone: AppliedLane[] = [];
  /** the cuts given back: two findings that one cut cleared have a row each, and a clip taken out whole would come back twice */
  const given = new Set<string>();
  /** The project with the batch done: joined first, so the rebuild sees the tracks as they were laid out. */
  const joined = () => batch.run(undone.length > 0 ? joinsOf(batch.sketch, undone, join) : []);
  /** … and the next one begun on it. Shared: a run is hundreds of rows, and a clone each was most of the undo. */
  const settle = (done: Txn): ResolvedProject => {
    const after = done.commit({ share: true });
    if (done.edits.length > 0) steps.push({ pre: from, edits: done.edits, after });
    batch = begin((from = after));
    undone = [];
    return after;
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
    const cuts = (row.applied ?? []).flatMap((l) => (l.kind === "cut" && l.clip ? [`${l.comp ?? ""} ${l.clip.id} ${JSON.stringify(l.bands)}`] : []));
    if (cuts.length > 0 && cuts.length === row.applied?.length && cuts.every((c) => given.has(c))) {
      refused.push({ row, why: "another row of this undo gave it back" });
      continue;
    }
    // a row that holds its clips as they were compares them with those there, and a sketch's have not their words yet
    if (undone.length > 0 && reversalOf(row).by === "edits") settle(joined());
    const plan = computeRevert(batch.sketch, row);
    if (!plan.ok) {
      refused.push({ row, why: plan.reason });
      continue;
    }
    if (plan.edits.length === 0) {
      refused.push({ row, why: "nothing left to undo" });
      continue;
    }
    const pre = batch.sketch;
    const lanes = row.applied ?? [];
    try {
      const silences = plan.edits.some((e) => e.type === "rebuildSequenceAlignment") && plan.edits.every((e) => e.type === "replaceTau" || e.type === "rebuildSequenceAlignment");
      if (!opts.noBatch && silences) {
        const next = batch.run(plan.edits);
        void next.sketch; // throws here, for this row, if it cannot be done
        batch = next;
        undone = [...undone, ...lanes];
      } else {
        const alone = begin(settle(joined())).run(plan.edits);
        settle(alone.run(lanes.length > 0 ? joinsOf(alone.sketch, lanes, join) : []));
      }
    } catch (e) {
      refused.push({ row, why: `could not be applied: ${(e as Error).message}` });
      continue;
    }
    for (const c of cuts) given.add(c);
    // the reverting row, shaped as FST writes it, so History shows the pair and can redo it
    done.push({ row, entry: reversingRow(row, { pre, edits: plan.edits, after: batch.sketch }, { at, comp: row.comp, sequence: start.scope?.sequenceRefIds }) });
  }
  let project: ResolvedProject | undefined;
  const all = () => (project ??= settle(joined()));
  return {
    get project() {
      return all();
    },
    get steps() {
      all();
      return steps;
    },
    done, refused,
  };
}
