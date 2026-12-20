/**
 * undo-keeps-stored-breaks.test.ts — silence then undo leaves the STORED sequence text as it
 * was, byte for byte, on a project whose stored text is not what a full rebuild would write.
 *
 * Such projects exist: an older roll-up left out paragraph breaks the tracks carry (one
 * speaker's track breaks a paragraph, the combined text runs on). The partial rebuild
 * re-merges only a span around the words an edit changed; a word in the span that the edit
 * did not change, beside the same neighbour as before, keeps its stored trailing, so the
 * track's break does not come into the combined text at a word no edit touched. (Writing the
 * fresh merge's trailing there added 51 breaks to a real episode over one silencing pass and
 * its undo.) The undo is the command line's (`undoRows`).
 */
import { describe, it, expect } from "vitest";
import { fullRebuild, rebuildSpanStart, scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => c.formattedWords.map((w) => w.formatted + w.trailing).join(""));
const clips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

/** The command line's undo of every row. */
function undo(start: ResolvedProject, rows: ManualEntry[]): ResolvedProject {
  const u = undoRows(start, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  return u.project;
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
