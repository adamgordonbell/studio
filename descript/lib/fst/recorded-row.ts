/**
 * recorded-row.ts — what an applied batch of edits leaves in the action log. The one place that
 * works it out, for the editor server (cli/fst-serve.ts), the CLI's edits (record-edit.ts) and the
 * CLI's undo (undo-rows.ts): each had its own copy, and a spread redone in one was not recorded as
 * the other recorded it. Pure, apart from the row ids and one console warning.
 */
import { findSpreadSpacers, type SpreadPlan, type SpreadRecord } from "../spread-edits.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import { attachSourceAnchors, computeAppliedLanes, computeInverseEdits, uninvertibleReason, warnUninvertible, type AppliedLane } from "./action-log.js";
import { buildActionRow, type ActionEntry, type ManualEntry } from "./resolved.js";

/** One write: the project it was computed on, its edits, and the project after them. */
export interface AppliedWrite {
  pre: ResolvedProject;
  edits: Edit[];
  after: ResolvedProject;
}

/** What a later undo of the write works from: the bands it changed; for a write that moved no clip,
 *  the edits that put it back; for one with neither, why it cannot be undone. */
export interface WriteRecord {
  lanes: AppliedLane[];
  inverse: Edit[];
  uninvertible?: string;
}

/** `planned`: the row also carries a spread's plan and is undone through that, so having no bands
 *  is no hole in the record and is not warned about. */
export function recordOfWrite(op: string, { pre, edits }: Pick<AppliedWrite, "pre" | "edits">, planned = false): WriteRecord {
  const lanes = computeAppliedLanes(pre, edits);
  // Ground comp cuts to track-source time so a later length change can't strand them (AppliedLane.src).
  attachSourceAnchors(pre, lanes);
  if (lanes.length > 0) return { lanes, inverse: [] };
  const inverse = computeInverseEdits(pre, edits);
  if (inverse.length > 0 || edits.length === 0 || planned) return { lanes, inverse };
  warnUninvertible(op, edits);
  const uninvertible = uninvertibleReason(edits);
  return { lanes, inverse, ...(uninvertible ? { uninvertible } : {}) };
}

/** A spread's plan as its row keeps it, with the two silences it put into `after`. */
export function spreadRecordOf(plan: SpreadPlan, after: ResolvedProject): SpreadRecord {
  const { first, second, pFirst, pSecond, d } = plan;
  const spacerIds = findSpreadSpacers(after, plan);
  return { first, second, pFirst, pSecond, d, ...(spacerIds ? { spacerIds } : {}) };
}

/** The row of a write that reversed `target` (undo, redo, or History's revert): always ONE row with
 *  the write's whole record, never split over the findings that came back (a multi-band undo recorded
 *  per finding lost the bands away from it, and its redo put back only part). A spread that was undone
 *  leaves its plan to redo from; one that was redone is a spread again, whose silences are new clips.
 *  `comp`: for a write whose bands name no composition of their own. */
export function reversingRow(
  target: ActionEntry,
  write: AppliedWrite,
  at: { at: string; comp?: string; sequence?: string[]; via?: "undo" | "redo" },
): ManualEntry {
  const op = `revert:${target.op}`;
  const { lanes, inverse, uninvertible } = recordOfWrite(op, write, !!(target.spread ?? target.spreadRedo));
  const spread = target.spreadRedo && spreadRecordOf(target.spreadRedo, write.after);
  return buildActionRow({ op, at: at.at, lanes, comp: lanes.find((l) => l.comp)?.comp ?? at.comp, sequence: at.sequence, spread }, null, {
    inverse,
    uninvertible,
    spreadRedo: target.spread,
    reverts: target.id,
    via: at.via,
  });
}
