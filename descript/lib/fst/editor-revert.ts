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
import { applyEdits } from "../store/apply-edits.js";
import { computeRevert } from "./revert.js";
import { attributableLanes, liveActions, type ActionEntry } from "./resolved.js";
import { rejoinCompEdits, rejoinEdits, restoredCompBands, type HostClip, type RestoredBands } from "./rejoin.js";
import type { RecordedClip } from "./action-log.js";

export type EditorRevertPlan =
  | {
      ok: true;
      /** What to apply: the revert, the joins, then the sequence rebuilds. */
      edits: Edit[];
      /** What to record the row from: the revert alone (see the header). */
      laneEdits: Edit[];
    }
  | { ok: false; reason: string };

/** Tau ids that a live row other than `except` names directly: a stored inverse (a contiguous
 *  merge's re-split addresses its head clip by id) and a spread's injected spacers. Everything
 *  else in a row is recording time. */
export function pinnedTauIds(log: ActionEntry[], except?: ActionEntry): Set<string> {
  const ids = new Set<string>();
  for (const e of liveActions(log)) {
    if (e === except || (except?.id && e.id === except.id)) continue;
    for (const ed of e.inverse ?? []) if (ed.type === "replaceTau") ids.add(ed.tauId);
    for (const s of [e.spread, e.spreadRedo]) {
      if (s?.spacerIds) {
        ids.add(s.spacerIds.first);
        ids.add(s.spacerIds.second);
      }
    }
  }
  return ids;
}

/** Every track clip the log has recorded a silence being cut out of, by ref. */
export function recordedHosts(log: ActionEntry[]): { refId: string; host: HostClip; clip?: RecordedClip }[] {
  return log.flatMap((e) => (e.applied ?? []).flatMap((l) => (l.kind === "silence" && l.track !== undefined && l.host ? [{ refId: l.refId, host: l.host, clip: l.clip }] : [])));
}

/**
 * `computeRevert` for the editor: the same plan, plus the join of every clip a track silence
 * or a composition cut being undone had split (`rejoinEdits`, `rejoinCompEdits`). `log` is the
 * action log the target came from (for the clips other rows recorded and the ids they pin). A
 * plan with nothing to join comes back as computeRevert made it.
 */
export function computeEditorRevert(project: ResolvedProject, entry: ActionEntry, log: ActionEntry[]): EditorRevertPlan {
  const plan = computeRevert(project, entry);
  if (!plan.ok) return plan;
  const plain: EditorRevertPlan = { ok: true, edits: plan.edits, laneEdits: plan.edits };
  if (!project.doc) return plain;
  const lanes = attributableLanes(entry) ?? [];
  const restored: RestoredBands[] = lanes
    .flatMap((l) => (l.kind === "silence" && l.track !== undefined ? [{ refId: l.refId, bands: l.bands, host: l.host, clip: l.clip }] : []));
  const cuts = restoredCompBands(lanes).filter((c) => c.host && c.clip);
  if (restored.length === 0 && cuts.length === 0) return plain;
  const rebuilds = plan.edits.filter((e) => e.type === "rebuildSequenceAlignment");
  const rest = plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment");
  let after: ResolvedProject;
  try {
    after = applyEdits(project, rest, { share: true, rebuildLater: true });
  } catch {
    return plain; // the plan itself will not apply: let the real apply say why
  }
  const pinned = pinnedTauIds(log, entry);
  const joins = [...rejoinEdits(after, restored, { hosts: recordedHosts(log), pinned }), ...rejoinCompEdits(after, cuts, { pinned })];
  if (joins.length === 0) return plain;
  return { ok: true, edits: [...rest, ...joins, ...rebuilds], laneEdits: plan.edits };
}
