/**
 * recorded-row.ts — what an applied batch of edits leaves in the action log. The one place that
 * works it out, for the editor server (write-record.ts), the CLI's edits (record-edit.ts) and the
 * CLI's undo (undo-rows.ts): each had its own copy, and a spread redone in one was not recorded as
 * the other recorded it. Pure, apart from the row ids and one console warning.
 */
import { findSpreadSpacers, type SpreadPlan, type SpreadRecord } from "../spread-edits.js";
import { partsBetween } from "../store/swap-parts.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import { attachSourceAnchors, computeAppliedLanes, computeInverseEdits, noteOwners, notePartings, uninvertibleReason, warnUninvertible, type AppliedLane } from "./action-log.js";
import { buildActionRow, reversalOf, type ActionEntry, type ManualEntry, type Reversal } from "./resolved.js";

/** One write: the project it was computed on, its edits, and the project after them. */
export interface AppliedWrite {
  pre: ResolvedProject;
  edits: Edit[];
  after: ResolvedProject;
}

/** What a write leaves: the bands it changed, and how it is reversed when that is not worked out from
 *  them. With neither, nothing can reverse it. */
export interface WriteRecord {
  lanes: AppliedLane[];
  by?: Reversal;
}

/** `planned`: a spread's reversal, which is its plan's whatever bands it changed. `after`: a change to clips that no
 *  band says (an edge moved by less than a band is long) is then recorded as the parts of the document it changed. */
export function recordOfWrite(op: string, { pre, edits, after }: Pick<AppliedWrite, "pre" | "edits"> & Partial<AppliedWrite>, planned?: Reversal): WriteRecord {
  const lanes = computeAppliedLanes(pre, edits);
  // Ground comp cuts to track-source time so a later length change can't strand them (AppliedLane.src).
  attachSourceAnchors(pre, lanes);
  if (planned) return { lanes, by: planned };
  if (lanes.length > 0 || edits.length === 0) return { lanes };
  const inverse = computeInverseEdits(pre, edits);
  if (inverse.length > 0) return { lanes, by: { by: "edits", edits: inverse } };
  const reason = uninvertibleReason(edits);
  const parts = after && edits.every((e) => e.type === "replaceTau") ? partsBetween(after.doc, pre.doc) : [];
  if (parts.length > 0) return { lanes, by: { by: "edits", edits: [{ type: "swapParts", parts }] } };
  warnUninvertible(op, edits);
  return { lanes, ...(reason ? { by: { by: "none", reason } } : {}) };
}

/** Kinds of edit a row takes back by its stored inverse (`computeInverseEdits`). */
const INVERTED: ReadonlySet<Edit["type"]> = new Set(["setTrackTrailings", "setSceneEffects", "setMarkerTexts", "addComposition", "setSequenceBreaks", "setSequenceWords", "swapParts"]);
/** The kinds of edit in a write that its record does not hold: undone, those stay. */
export function notHeld(edits: readonly Edit[], { lanes, by }: WriteRecord): Edit["type"][] {
  if (by?.by === "spread" || by?.by === "respread") return [];
  if (by?.by === "edits" && by.edits.length > 0 && by.edits.every((e) => e.type === "swapParts")) return []; // the whole write
  const clips = lanes.length > 0 || by?.by === "edits" && !by.edits.every((e) => INVERTED.has(e.type));
  return [...new Set(edits.map((e) => e.type))].filter((t) => t !== "rebuildSequenceAlignment" && (t === "replaceTau" || (t === "insertTaus" && by?.by === "edits") || t === "setMarkerAnchors" ? !clips : lanes.length > 0 || !by || !INVERTED.has(t)));
}

/** Why the rows of a write take none of it back; undefined when they do. */
export function noWayBack(rows: readonly ActionEntry[]): string | undefined {
  if (!rows.length) return "nothing was recorded of it";
  const ways = rows.map(reversalOf), none = ways.find((w) => w.by === "none");
  return none && ways.every((w) => w.by === "none") ? none.reason : undefined;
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
  at: { at: string; comp?: string; sequence?: string[]; via?: "undo" | "redo"; by?: Reversal; mended?: string[] },
): ManualEntry {
  const op = `revert:${target.op}`;
  const was = reversalOf(target);
  const { lanes, by } = recordOfWrite(op, write, at.by ??
    (was.by === "spread" ? { by: "respread", plan: was.plan }
    : was.by === "respread" ? { by: "spread", plan: spreadRecordOf(was.plan, write.after) }
    : undefined));
  notePartings(write.pre, lanes, target.applied ?? []);
  noteOwners(write.after, lanes, target.applied ?? []);
  return buildActionRow({ op, at: at.at, lanes, by, comp: lanes.find((l) => l.comp)?.comp ?? at.comp, sequence: at.sequence, mended: at.mended }, null, { reverts: target.id, via: at.via });
}
