/**
 * fst/record-edit.ts — turn an applied Edit[] into action-log rows, for edits made
 * OUTSIDE the fst-serve UI (the `descript edit` CLI: fillers, continuers, bleeds,
 * silence). The UI path records inside fst-serve's write tail; this is the same idea
 * for the CLI, so those removals show up in the History list and are revertible/
 * jumpable exactly like an interactive redact.
 *
 * Lint-free by design: the lanes come straight from the edits (computeAppliedLanes,
 * diffing each replaced audio clip against the pre-edit doc), so no energy decode or
 * rule pass is needed — a CLI edit stays cheap. ONE row per lane (per removed span),
 * so a specific filler / silence / bleed can be reverted on its own.
 *
 * `apply-strikes` is the op that showed why "per removed span" was the wrong unit on its own:
 * a strike MUTES rather than removes, so its rows used to describe only the inter-word gaps
 * its re-split incidentally dropped. It now yields `mute` lanes too — a struck run gets its
 * own row, revertible on its own, alongside the `cut` rows for those gaps.
 *
 * An op that replaces no tau (create-composition, apply-effects) has no lane to record
 * and used to yield no row at all. It now yields ONE row carrying a stored `inverse`
 * (computeInverseEdits) — a previous effects value, a composition name — because a write
 * that changed the document and left no trace is exactly the hole the action log exists
 * to close. A batch with neither lanes nor an inverse still writes no row, but it says so
 * loudly (warnUninvertible) instead of returning [] in silence.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import {
  computeAppliedLanes,
  attachSourceAnchors,
  computeInverseEdits,
  uninvertibleReason,
  warnUninvertible,
} from "./action-log.js";
import { buildActionRow, type ManualEntry } from "./resolved.js";

/** One manual action-log entry per removed band in `edits`, tagged `op` — or a single
 *  inverse-bearing row when the edits moved no taus. `comp` is the fallback comp stamp for
 *  lanes that don't carry their own (they usually do). Returns [] only when the edits are
 *  reversible by nothing, which is warned about rather than swallowed. */
export function manualEntriesForEdits(
  preProject: ResolvedProject,
  edits: Edit[],
  opts: { op: string; comp?: string },
): ManualEntry[] {
  const lanes = computeAppliedLanes(preProject, edits);
  const at = new Date().toISOString();
  if (lanes.length === 0) {
    const inverse = computeInverseEdits(preProject, edits);
    const core = { op: opts.op, at, comp: opts.comp };
    // ONE ROW PER INVERSE EDIT, not one row for the batch. Each inverse edit is a
    // self-contained reversal of one independent unit (one merged run, one scene's
    // effects), so splitting them keeps the log reviewable after the fact and lets a
    // single unit be rolled back out of order — the whole point of recording a batch.
    // Collapsed into one row, `lint --fix` on 27 runs was a single all-or-nothing ↩.
    if (inverse.length > 0) return inverse.map((inv) => buildActionRow(core, null, { inverse: [inv] }));
    if (edits.length > 0) warnUninvertible(opts.op, edits);
    const uninvertible = uninvertibleReason(edits);
    return uninvertible ? [buildActionRow(core, null, { uninvertible })] : [];
  }
  // The rows below record the clip changes (and the sequence rebuild that follows a track
  // one). Anything else that rode in the same batch, such as a text or word fix, is not in
  // them and will not be undone with them: say so, or the gap is silent.
  const unrecorded = [...new Set(edits.map((e) => e.type))].filter((t) => t !== "replaceTau" && t !== "rebuildSequenceAlignment");
  if (unrecorded.length) {
    console.warn(`[partly recorded] ${opts.op}: History can undo the clip changes of this batch but not the rest of it (edit types: ${unrecorded.join(", ")})`);
  }
  // Ground comp cuts to track-source time so a later length change can't strand them.
  attachSourceAnchors(preProject, lanes);
  return lanes.map((lane) => buildActionRow({ op: opts.op, at, lanes: [lane], comp: lane.comp ?? opts.comp }, null));
}
