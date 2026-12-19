/**
 * undo-keeps-stored-breaks.test.ts — silence then undo leaves the STORED sequence text as it
 * was, byte for byte, on a project whose stored text is not what a full rebuild would write.
 *
 * Such projects exist: an older roll-up left out paragraph breaks the tracks carry (one
 * speaker's track breaks a paragraph, the combined text runs on). The partial rebuild
 * re-merges only a span around the words an edit changed, and inside that span it used to
 * write the fresh merge's trailing for every word, so the track's break came into the combined
 * text at a word no edit touched, and the undo, re-merging the same span, wrote it again.
 * On a real episode (with silences then snapped outward to a 0.1 s grid, which widened the
 * spans) one silencing pass and its undo added 51 breaks. A word in the span that the edit did not
 * change, beside the same neighbour as before, keeps its stored trailing.
 */
import { describe, it, expect } from "vitest";
import { fullRebuild, rebuildSpanStart, scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { computeRevert, rejoinRestoredEdits } from "../lib/fst/revert.js";
import { partialRebuildBase } from "../lib/store/sequence-alignment.js";
import type { Edit } from "../lib/store/types.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => c.formattedWords.map((w) => w.formatted + w.trailing).join(""));
const clips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

/** The batched undo of cli/revert.ts: clip edits first, one re-join, one partial rebuild. */
function undo(start: ResolvedProject, rows: ManualEntry[]): ResolvedProject {
  let project = start;
  const bases = new Map(project.sequences.map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)]));
  const owed = new Map<string, Edit>();
  const restored: Parameters<typeof rejoinRestoredEdits>[1] = [];
  for (const row of [...rows].reverse()) {
    const plan = computeRevert(project, row);
    if (!plan.ok) throw new Error(plan.reason);
    for (const e of plan.edits) if (e.type === "rebuildSequenceAlignment") owed.set(e.sequenceMediaRefId, e);
    project = applyEdits(project, plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment"), { rebuildLater: true });
    for (const l of row.applied ?? []) if (l.kind === "silence" && l.track) restored.push({ refId: l.refId, bands: l.bands, host: l.host });
  }
  const joins = rejoinRestoredEdits(project, restored);
  if (joins.length) project = applyEdits(project, joins, { rebuildLater: true });
  return applyEdits(project, [...owed.values()], { rebuildBases: bases });
}

describe("silence then undo on a project whose stored text lacks a track's paragraph break", () => {
  it("stored sequence text and every composition's text come back byte for byte", () => {
    const { p0, ti, w, x, spec } = scenario();
    // the setup: the track has the break, the stored combined text does not, a full rebuild would
    expect(p0.tracks[ti].formattedWords.find((v) => v.startTime === w.startTime)?.trailing).toBe("\n");
    expect(seqText(p0)).not.toBe(seqText(fullRebuild(p0)));
    // the partial rebuild around the silenced word reaches the word with the break
    expect(rebuildSpanStart(x)).toBeLessThanOrEqual((w.startTime + w.endTime) / 2);

    const { edits } = buildTrackRedactBatchEdits(p0, [spec]);
    // the silence is laid exactly over the word (no snap): its spacer is the word's length
    const spacer = edits.flatMap((e) => (e.type === "replaceTau" ? e.newTaus ?? [] : [])).find((n) => !n.mediaRefId);
    expect(Math.abs((spacer?.duration ?? 0) - (x.endTime - x.startTime))).toBeLessThan(1e-9);
    const rows = manualEntriesForEdits(p0, edits, { op: "remove-continuers" });
    const p1 = applyEdits(p0, edits, { share: true });
    expect(seqText(p1)).not.toBe(seqText(p0)); // the silenced word left the combined text
    // the forward edit did not take the track's break into the combined text either
    expect(seqText(p1).split("\n").length).toBe(seqText(p0).split("\n").length);

    const p2 = undo(p1, rows);
    expect(clips(p2)).toStrictEqual(clips(p0));
    expect(seqText(p2)).toBe(seqText(p0));
    expect(compTexts(p2)).toStrictEqual(compTexts(p0));
  }, 120_000);
});
