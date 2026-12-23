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
 *
 * The undo is the command line's (`undoRows`, as `descript revert` calls it), over a run of many
 * silences on both tracks.
 */
import { describe, it, expect } from "vitest";
import { cliUndo, rolledUp, seqText, storedSeq, trackClips } from "./exact-fixtures.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { trackById } from "../lib/id-types.js";

describe("silence then undo leaves the tracks and the sequence text exactly as they were", () => {
  it("clip count, ids, offsets, durations (to the bit), clip text and sequence text all return", () => {
    // The fixture's sequence text was not written by this roll-up, so start from the roll-up's
    // own reading of the tracks: the claim is about the undo, not about that first difference.
    const p0 = rolledUp();
    // a word from every third clip-ish stretch of each track, so many clips are split and re-joined
    const specs = p0.tracks.flatMap((t) =>
      t.formattedWords.filter((_, i) => i % 150 === 4).map((w) => ({ track: trackById(t.mediaRef.id), s0: w.startTime, s1: w.endTime })),
    ) as Parameters<typeof buildTrackRedactBatchEdits>[1];
    const { edits } = buildTrackRedactBatchEdits(p0, specs);
    expect(edits.length).toBeGreaterThan(0);
    const p1 = applyEdits(p0, edits);
    const rows = manualEntriesForEdits(p0, edits, { op: "remove-continuers" });
    expect(rows.every((r) => (r.applied ?? []).filter((l) => l.kind === "silence" && l.track).every((l) => l.host))).toBe(true);
    expect(trackClips(p1)).not.toEqual(trackClips(p0));

    const p2 = cliUndo(p1, rows).project;
    expect(trackClips(p2)).toStrictEqual(trackClips(p0));
    expect(seqText(p2)).toBe(seqText(p0));
    expect(storedSeq(p2)).toEqual(storedSeq(p0));
  }, 120_000);
});
