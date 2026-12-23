/**
 * tight-seam-in-comp.ts — what one composition does with a tight seam of its sequence
 * (tau-tight-seam): the question the editor's Problems panel asks before it shows the row.
 */
import { isHeard } from "./heard.js";

/** Where a tight seam sits in one COMPOSITION — which decides whether an editor working in
 *  that comp can hear it (2026-10-30 census of one draft: of 220 seams, 100 absent, 61
 *  through, 50 clean-cut, 9 near-cut, 0 grabs):
 *   absent    — the seam is in material the comp doesn't play
 *   through   — one kept clip spans it with room each side: it plays exactly as recorded,
 *               which is just how the two people talk
 *   clean-cut — only one side plays, and the comp's cut lands in the gap between them
 *   grabs     — only one side plays, and its kept clip runs into the OTHER speaker: the
 *               "take the host, you'll get the guest" hazard this rule exists for, now real
 *   near-cut  — both sides play but an edit sits within PAD of the seam
 *  The rule itself predicts trouble for cuts not yet made (sequence prep: spread-tight-seam);
 *  this is the comp-time question of whether any cut actually made it real.
 *  Comp taus cite the combined sequence ref, so their offsets are on the seam's clock. */
export type SeamInComp = "absent" | "through" | "clean-cut" | "grabs" | "near-cut";
export function tightSeamInComp(
  taus: readonly { audioSegment?: { mediaRefId?: string; offset: number; duration?: number; gain?: number }; isBlocked?: boolean }[],
  aEnd: number,
  seam: number,
): SeamInComp {
  const PAD = 0.3;
  const bStart = aEnd + seam;
  const lo = Math.min(aEnd, bStart), hi = Math.max(aEnd, bStart);
  const kept: [number, number][] = [];
  for (const t of taus) {
    if (isHeard(t) && t.audioSegment.duration != null) kept.push([t.audioSegment.offset, t.audioSegment.offset + t.audioSegment.duration]);
  }
  if (kept.some(([a, b]) => a <= lo - PAD && b >= hi + PAD)) return "through";
  if (!kept.some(([a, b]) => b > lo - PAD && a < hi + PAD)) return "absent";
  // A side PLAYS when a kept clip carries its edge phrase (the last/first PAD of it) — a clip
  // that only pokes a few ms past the seam is the other side's grab, not this side playing.
  const aClip = kept.find(([a, b]) => a <= aEnd - PAD && b >= aEnd);
  const bClip = kept.find(([a, b]) => a <= bStart && b >= bStart + PAD);
  if (aClip && bClip) return "near-cut";
  if (aClip) return aClip[1] > bStart + 0.02 ? "grabs" : "clean-cut";
  if (bClip) return bClip[0] < aEnd - 0.02 ? "grabs" : "clean-cut";
  return "near-cut"; // only fragments near the seam — worth a look
}
