/**
 * Findings from the text-layer conversion audit: one crossing done two ways. The passing tests
 * pin the drift fallback both ways share (pairClip); each `it.fails` is a difference the audit
 * found and did not fix — it passes once the behaviour is decided and made consistent.
 */
import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { appRollupForSequence, formattedWordsForTrack } from "../lib/resolve-formatted-words.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { AlignmentWord, Tau } from "../lib/types.js";

const word = (w: string, start: number, end: number): AlignmentWord => ({ word: w, startTime: start, endTime: end, speaker: { speakerId: "s1" } });
const clip = (text: string, offset: number, duration: number): Tau => makeTau({ text, mediaRefId: "ref-1", offset, duration });

// One track, two clips. The first clip's text pairs ("Hello there.") or has drifted (one word
// short), the second pairs.
const alignment = asRawWords([word("hello", 0, 1), word("there", 1, 2), word("good", 2, 3), word("bye", 3, 4)]);
const paired = [clip("Hello there.\n", 0, 2), clip("Good bye.\n", 2, 2)];
const drifted = [clip("Hello.\n", 0, 2), clip("Good bye.\n", 2, 2)];
const rollUp = (taus: Tau[]) => appRollupForSequence([{ taus, alignment }]);

describe("raw → track, drift fallback (pairClip)", () => {
  it("a drifted clip keeps its raw words in the track words", () => {
    const out = formattedWordsForTrack(drifted, alignment);
    expect(out.map((w) => w.formatted)).toEqual(["hello", "there", "Good", "bye."]);
  });

  it("a drifted clip keeps its raw words in the roll-up", () => {
    expect(rollUp(drifted).map((w) => w.formatted)).toEqual(["hello", "there", "Good", "bye."]);
  });
});

describe("audit findings", () => {
  // The track words end a drifted clip with "\n" ("a clip's text ends its paragraph",
  // pairClipTexts); the roll-up's inputs do not, so the same drifted clip ends its paragraph in
  // the track text but not in a rolled-up sequence — where a clip that pairs does.
  it.fails("a drifted clip ends its paragraph in the roll-up as a paired clip does", () => {
    const pairedBreak = rollUp(paired)[1].trailing;
    expect(pairedBreak).toBe("\n");
    expect(rollUp(drifted)[1].trailing).toBe(pairedBreak);
  });

  it("…while the track words already agree", () => {
    expect(formattedWordsForTrack(drifted, alignment)[1].trailing).toBe(formattedWordsForTrack(paired, alignment)[1].trailing);
  });
});
