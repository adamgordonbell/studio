/**
 * clean-keeps-track-breaks.test.ts — putting a transcript back (`replace-sequence-transcript`)
 * does not move the break at a speaker change down onto the tracks.
 *
 * That break belongs to the combined text: the roll-up writes it at every speaker change.
 * The cleaned markdown has it too, and the words carry it on their `trailing`; handed down
 * to a track unchanged, it becomes a paragraph break in the middle of one speaker's sentence
 * as soon as the other speaker's word between is silenced, moved or lost in the merge
 * ("…the little thing?" / "on it.").
 */
import { describe, it, expect } from "vitest";
import { tierRolledUp } from "./ui-edit-slice.js";
import { replaceTranscript } from "../lib/clean-into-descript.js";
import { pickedWords } from "../lib/resolve-formatted-words.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";

describe("an unchanged transcript put back leaves the tracks' spacing alone", () => {
  it("nothing is written", () => {
    // from the roll-up's own reading of the fixture, so "unchanged" means unchanged
    const p0 = tierRolledUp();
    const seq = p0.sequences[0];
    const r = replaceTranscript(p0, seq.mediaRef.id, renderFormattedWords(seq.formattedWords));
    expect(r.gate.errors).toEqual([]);
    expect([r.edits, r.misses]).toEqual([[], []]);
    expect(r.after).toBe(p0);
  }, 120_000);

  it("a fix to the last word of a turn takes no break down with it", () => {
    const p0 = tierRolledUp();
    const seq = p0.sequences[0];
    const words = seq.formattedWords;
    // the last word of a turn, one its track runs on after
    const { picked } = pickedWords(seq);
    const i = picked.findIndex((w, k) => k > 20 && w.trailing === "\n" && w.own.trailing === " " && picked[k + 1].origin.track !== w.origin.track);
    expect(i).toBeGreaterThan(0);
    const said = words.map((w, k) => (k === i ? { ...w, formatted: `${w.bare}!?` } : w));
    const r = replaceTranscript(p0, seq.mediaRef.id, renderFormattedWords(said));
    expect(r.made.map((e) => e.words.map((w) => [w.formatted, w.trailing]))).toEqual([[[`${words[i].bare}!?`, " "]]]);
    expect(renderFormattedWords(r.after.sequences[0].formattedWords)).toBe(renderFormattedWords(said));
  }, 120_000);
});
