/**
 * fst/editor-revert.ts — the editor's undo: `computeRevert`, then the re-join the command
 * line's undo does (lib/fst/undo-rows.ts), in one batch.
 *
 * Undoing a track silence restores the audio between the two pieces the silence split its clip
 * into; the join then makes the pieces one clip again with its recorded duration
 * (`rejoinEdits`), so silence-then-undo leaves the document exactly as it was. Without it the
 * clip stays split, a hair off in duration, and the roll-up can pick differently. Undoing a composition
 * cut puts the material back as a clip of its own between the pieces the cut left; the join
 * gives the clip the row recorded back (`rejoinCompEdits`).
 *
 * WHY THE JOIN NEEDS NO HELP FROM THE LOG. A row addresses track clips by RECORDING TIME
 * (`AppliedLane`: ref + source bands, located against the live document when it is reverted),
 * not by tau id, so a row recorded against the split pieces still finds its material in the
 * joined clip. The redo of an undo re-silences its recorded band in whatever clip covers it
 * now, which is the joined clip, and splits it exactly as the silence first did; the next undo
 * joins it again (undo → redo → undo is exact). The few things that DO name a tau id are
 * collected below (`pinnedTauIds`) and a run holding one is left split.
 *
 * WHY THE ROW IS RECORDED FROM `laneEdits`, NOT `edits`. The row of a write is derived from
 * the edits it applied, diffed against the pre-edit document (`computeAppliedLanes`). The join
 * edits address pieces the same batch minted, and read as a phantom `cut` of the right-hand
 * piece and a `restore` of everything after the left one; a redo of such a row looks for a
 * composition and refuses. A join removes and restores nothing (the clip plays the same
 * audio), so the row is recorded from the revert's own edits only.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import { begin } from "../store/txn.js";
import { computeRevert } from "./revert.js";
import { attributableLanes, liveActions, reversalOf, type ActionEntry } from "./resolved.js";
import { changesAClip, joinsOf, recordedHosts, type RejoinOptions } from "./rejoin.js";

export type EditorRevertPlan =
  | {
      ok: true;
      /** What to apply: the revert, the joins, then the sequence rebuilds. */
      edits: Edit[];
      /** What to record the row from: the revert alone (see the header). */
      laneEdits: Edit[];
    }
  | { ok: false; reason: string };

/** Tau ids that a live row names directly: a stored inverse (a contiguous
 *  merge's re-split addresses its head clip by id) and a spread's injected spacers. Everything
 *  else in a row is recording time. */
function pinnedTauIds(log: ActionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const e of liveActions(log)) {
    // An undo's own row does not count: its redo comes after the redo of everything undone since,
    // which makes the pieces again.
    if (e.via === "undo") continue;
    const r = reversalOf(e);
    if (r.by === "edits") for (const ed of r.edits) if (ed.type === "replaceTau") ids.add(ed.tauId);
    if (r.by === "spread" || r.by === "respread") for (const id of Object.values(r.plan.spacerIds ?? {})) ids.add(id);
  }
  return ids;
}

/** What the log says of the clips an undo joins again: the clips other rows recorded, and the pieces
 *  that a row still in effect once `undoing` are gone names by id. */
export function joinOptions(log: ActionEntry[], undoing: readonly ActionEntry[]): RejoinOptions {
  const gone = new Set(undoing.map((e) => e.id ?? e));
  return { hosts: recordedHosts(log.filter((e) => !e.reverts).flatMap((e) => e.applied ?? [])), pinned: pinnedTauIds(log.filter((e) => !gone.has(e.id ?? e))) };
}

/**
 * `computeRevert` for the editor: the same plan, plus the join of every clip a track silence
 * or a composition cut being undone had split (`joinsOf`). `log` is the
 * action log the target came from (for the clips other rows recorded and the ids they pin). A
 * plan with nothing to join comes back as computeRevert made it.
 */
export function computeEditorRevert(project: ResolvedProject, entry: ActionEntry, log: ActionEntry[]): EditorRevertPlan {
  const plan = computeRevert(project, entry);
  if (!plan.ok) return plan;
  const plain: EditorRevertPlan = { ok: true, edits: plan.edits, laneEdits: plan.edits };
  const lanes = attributableLanes(entry) ?? [];
  // parts as they were (lib/store/swap-parts.ts) are the whole of it
  if (plan.edits.some((e) => e.type === "swapParts") || !lanes.some(changesAClip)) return plain;
  const undo = begin(project).run(plan.edits);
  let left: ResolvedProject;
  try {
    left = undo.sketch;
  } catch {
    return plain; // the plan itself will not apply: let the real apply say why
  }
  const joins = joinsOf(left, lanes, joinOptions(log, [entry]));
  return joins.length > 0 ? { ...plain, edits: undo.run(joins).edits } : plain;
}
