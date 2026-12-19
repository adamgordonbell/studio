/**
 * revert-exact.test.ts — silencing words on a track and undoing it gives the track back
 * EXACTLY: the same clips, the same text, and the same duration to the last bit.
 *
 * The last bit matters. The app's roll-up lays out each track clip's energy in whole
 * tenths of a second (`Math.trunc(duration * 10)`), so a re-joined clip whose duration comes
 * back as `end - offset` (37.599999999999994 for 37.6) can lose a sample there, shift every
 * later energy value on its track by 0.1 s, and change which words the app keeps from there
 * on; and the undo self-check compares durations bit for bit. The undo therefore restores the duration the clip had
 * (`AppliedLane.host`), not arithmetic on its pieces.
 */
import { describe, it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { computeRevert, rejoinRestoredEdits } from "../lib/fst/revert.js";
import { partialRebuildBase } from "../lib/store/sequence-alignment.js";
import type { Edit } from "../lib/store/types.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const clips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));
const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");

/** The batched undo of cli/revert.ts: clip edits first, one re-join, one sequence rebuild. */
function undo(start: ResolvedProject, rows: ManualEntry[], keepHost: boolean): ResolvedProject {
  let project = start;
  const bases = new Map(project.sequences.map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)]));
  const owed = new Map<string, Edit>();
  const restored: Parameters<typeof rejoinRestoredEdits>[1] = [];
  for (const row of [...rows].reverse()) {
    const plan = computeRevert(project, row);
    expect(plan.ok).toBe(true);
    if (!plan.ok) continue;
    for (const e of plan.edits) if (e.type === "rebuildSequenceAlignment") owed.set(e.sequenceMediaRefId, e);
    project = applyEdits(project, plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment"), { rebuildLater: true });
    for (const l of row.applied ?? []) if (l.kind === "silence" && l.track) restored.push({ refId: l.refId, bands: l.bands, host: keepHost ? l.host : undefined });
  }
  const joins = rejoinRestoredEdits(project, restored);
  if (joins.length) project = applyEdits(project, joins, { rebuildLater: true });
  return applyEdits(project, [...owed.values()], { rebuildBases: bases });
}

describe("silence then undo leaves the tracks and the sequence text exactly as they were", () => {
  it("clip count, offsets, durations (to the bit), clip text and sequence text all return", () => {
    // The fixture's sequence text was not written by this roll-up, so start from the roll-up's
    // own reading of the tracks: the claim is about the undo, not about that first difference.
    const raw = freshProject();
    const p0 = applyEdits(raw, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: raw.sequences[0].mediaRef.id, full: true } as Edit]);
    // a word from every third clip-ish stretch of each track, so many clips are split and re-joined
    const specs = p0.tracks.flatMap((t) =>
      t.formattedWords.filter((_, i) => i % 150 === 4).map((w) => ({ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime })),
    ) as Parameters<typeof buildTrackRedactBatchEdits>[1];
    const { edits } = buildTrackRedactBatchEdits(p0, specs);
    expect(edits.length).toBeGreaterThan(0);
    const p1 = applyEdits(p0, edits);
    const rows = manualEntriesForEdits(p0, edits, { op: "remove-continuers" });
    expect(rows.every((r) => (r.applied ?? []).filter((l) => l.kind === "silence" && l.track).every((l) => l.host))).toBe(true);
    expect(clips(p1)).not.toEqual(clips(p0));

    const p2 = undo(p1, rows, true);
    expect(clips(p2)).toStrictEqual(clips(p0));
    expect(seqText(p2)).toBe(seqText(p0));
  }, 120_000);
});
