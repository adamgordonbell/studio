/**
 * spread-tight-seam-edits.ts — batch auto-resolve of every tight-seam (GRAZE) lint row.
 *
 * The sibling of `spread-crosstalk` (see that file for the shared machinery narrative),
 * for the OTHER end of the overlap spectrum: not a real talk-over but a graze — the
 * outgoing voice hasn't quite cleared the incoming one, so no clean cut seam exists (the
 * "take the host, you get the guest" case). `tauTightSeamRule` finds them in the near-zero band and
 * prices the same two spread directions; this op applies the cheaper one per row.
 *
 * Where it differs from crosstalk:
 *   - Detection reads TRACK WORDS via scene clocks (`computeTightSeams`), not comp taus,
 *     so it needs no `withScannablePassthroughComps` split — a fresh passthrough comp
 *     scans identically to a cut one.
 *   - The rule already gates to MINOR spreads (d ≤ MAX_MINOR_D): a seam whose fix would
 *     balloon into a full de-overlap is dropped as dense crosstalk, not a graze. So every
 *     row here is a cheap nudge (~0.15–0.30s); the batch total is a fraction of crosstalk's.
 *
 * Tight-seam rows carry no turn, so `selectSpread` orders their offers cheapest-first.
 * Everything else is shared verbatim via `finishSpreadBatch`: latest-first apply order
 * (rows inside an applied neighbour's window are marked covered, not re-spread on a stale
 * span), fallback to the other offer when the first fails to apply, `computeSpreadEdits`,
 * and the resolved action-log rows (drift-compensated span + post-apply spacer ids) so
 * each nudge jumps + reverts in FST History exactly like a crosstalk spread.
 */

import { requireSeqSpan } from "./lint/finding-span.js";
import type { DescriptDocument, ResolvedProject, SequenceScope } from "./types.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";
import { computeTightSeams } from "./lint/rules/tau-tight-seam.js";
import { lintInputs } from "./lint/inputs.js";
import { finishSpreadBatch, selectSpread, type CrosstalkRow, type SpreadCrosstalkResult } from "./spread-crosstalk-edits.js";

/**
 * Run the tight-seam detector and reduce each finding to its priced direction offers
 * (or a skip). Pure — no edits applied. Rows sorted by s0 ascending (display order).
 * Reuses `selectSpread` (the crosstalk decision policy) since the payload shape is the
 * same: text, runWords, and `spreads` offers.
 */
/** How far over its priced cost a nudge may come out at apply time before the batch leaves it. */
const APPLY_SLACK = 0.25;

export function planSpreadTightSeam(doc: DescriptDocument, tracks: TrackEnergy[], scope?: SequenceScope): CrosstalkRow[] {
  // within the project's sequence scope: a twin's tracks are not this sequence's peers (lib/sequence-twins.ts)
  const issues = computeTightSeams(lintInputs({ doc, tracks, ...(scope ? { scope } : {}) }));
  const rows: CrosstalkRow[] = [];
  for (const { data: d } of issues) {
    const { offers, skip } = selectSpread(d);
    // the true collision (negative seam) — apply-time overlap must match the priced one.
    const overlap = Math.max(0, -d.seam);
    // a graze with no clean cut (every direction would split bleed) carries its real
    // reason — surface that, not selectSpread's generic "no offer".
    // A graze is a MINOR nudge by definition. If the spread costs much more by the time it is
    // applied (an earlier nudge of the batch moved the ground under this row), it is no longer
    // the fix that was priced — leave it for a manual call rather than pay it.
    const maxCost = offers.length ? Math.max(...offers.map((o) => o.d)) + APPLY_SLACK : undefined;
    rows.push({ ...requireSeqSpan(d, "spread-tight-seam"), overlap, gap: d.gap, text: (d.text ?? "").trim(), interloper: d.interloper, offers, skip: d.blocked ?? skip, ...(maxCost != null ? { maxCost } : {}) });
  }
  rows.sort((a, b) => a.s0 - b.s0);
  return rows;
}

/**
 * Plan + apply the whole batch. Same shape and invariants as `computeSpreadCrosstalk`:
 * latest-first onto a running project copy, cheapest direction first with fallback, one
 * drift-compensated resolved entry per applied nudge (rule `tau-tight-seam`). Returns the
 * final project and the entries for the caller to `addResolved` after it saves.
 */
export function computeSpreadTightSeam(
  project: ResolvedProject,
  rawDoc: DescriptDocument,
  tracks: TrackEnergy[],
): SpreadCrosstalkResult {
  const rows = planSpreadTightSeam(rawDoc, tracks, project.scope);
  return finishSpreadBatch(project, rows, (row, offer) => ({
    rule: "tau-tight-seam",
    message: row.text
      ? `tight seam opened (${offer.first}→${offer.second}): "${row.text}"`
      : `tight seam opened (${offer.first}→${offer.second})`,
  }));
}
