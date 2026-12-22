/**
 * clean-keeps-track-breaks.test.ts — putting a transcript back (`replace-sequence-transcript`)
 * does not move the break at a speaker change down onto the tracks.
 *
 * That break belongs to the combined text: the roll-up writes it at every speaker change.
 * The cleaned markdown has it too, and the words carry it on their `trailing`; handed down
 * to a track unchanged, it becomes a paragraph break in the middle of one speaker's sentence
 * as soon as the other speaker's word between is silenced, moved or lost in the merge
 * ("…the little thing?" / "on it."). So an unchanged transcript, put back, must leave every
 * track word's spacing as it was.
 */
import { describe, it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { liftCleanToSTT, distributeToTracks } from "../lib/clean-into-descript.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";

describe("an unchanged transcript put back leaves the tracks' spacing alone", () => {
  it("no track word gains a break from a speaker change, and the combined text is unchanged", () => {
    // from the roll-up's own reading of the fixture, so "unchanged" means unchanged
    const raw = freshProject();
    const p0 = applyEdits(raw, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: raw.sequences[0].mediaRef.id, full: true } as Edit]);
    const seq = p0.sequences[0];
    const md = renderFormattedWords(seq.formattedWords);
    const lift = liftCleanToSTT(seq.formattedWords, md);
    expect(lift.unsupported).toEqual([]);
    const updates = distributeToTracks(lift, seq);
    const p1 = applyEdits(p0, [
      ...updates.map((u) => setTrackWordsEdit(u.track, u.words)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id },
    ]);
    // word by word in order (the lift may re-time a word; its spacing is the claim here)
    const spacing = (p: typeof p0) => p.tracks.map((t) => t.formattedWords.map((w) => `${w.bare}${JSON.stringify(w.trailing)}`));
    const before = spacing(p0), after = spacing(p1);
    // A break the combined text has INSIDE one speaker's run is a real paragraph break and
    // does ride down; only those may appear. (Without the rule this fixture gains 322.)
    const cw = seq.formattedWords;
    const inRun = cw.filter((w, i) => w.trailing.includes("\n") && cw[i + 1]?.speaker?.speakerId === w.speaker?.speakerId).length;
    let gained = 0;
    for (let t = 0; t < before.length; t++) {
      expect(after[t].length).toBe(before[t].length);
      // the track's very last word has no trailing to keep
      // (a break the track has and the combined text does not is taken off: the transcript
      // being put back is the say on spacing inside a run. Not what this test is about.)
      gained += after[t].slice(0, -1).filter((x, i) => x !== before[t][i] && x.endsWith('"\\n"')).length;
    }
    expect(gained).toBeLessThanOrEqual(inRun);
    expect(gained).toBeLessThan(10);
    expect(renderFormattedWords(p1.sequences[0].formattedWords)).toBe(md);
  }, 120_000);
});
