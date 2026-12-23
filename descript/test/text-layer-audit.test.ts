/**
 * Findings from the text-layer conversion audit: one crossing done two ways. The passing tests
 * pin the drift fallback both ways share (pairClip), including the paragraph break it ends a
 * drifted clip with.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { asRawWords, asSeqWords } from "../lib/text-layer.js";
import { tauWords } from "../lib/comp-roundtrip/pull.js";
import { sequenceRollup, formattedWordsForTrack, sourceTranscriptText } from "../lib/resolve-formatted-words.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { AlignmentWord, FormattedWord, TrackTau } from "../lib/types.js";

const word = (w: string, start: number, end: number): AlignmentWord => ({ word: w, startTime: start, endTime: end, speaker: { speakerId: "s1" } });
const clip = (text: string, offset: number, duration: number): TrackTau => makeTau({ text, mediaRefId: "ref-1", offset: asTrack(offset), duration });

// One track, two clips. The first clip's text pairs ("Hello there.") or has drifted (one word
// short), the second pairs.
const alignment = asRawWords([word("hello", 0, 1), word("there", 1, 2), word("good", 2, 3), word("bye", 3, 4)]);
const paired = [clip("Hello there.\n", 0, 2), clip("Good bye.\n", 2, 2)];
const drifted = [clip("Hello.\n", 0, 2), clip("Good bye.\n", 2, 2)];
const rollUp = (taus: TrackTau[]) => sequenceRollup([{ taus, alignment }]);

describe("raw → track, drift fallback (pairClip)", () => {
  it("a drifted clip keeps its raw words in the track words", () => {
    const out = formattedWordsForTrack(drifted, alignment);
    expect(out.map((w) => w.formatted)).toEqual(["hello", "there", "Good", "bye."]);
  });

  it("a drifted clip keeps its raw words in the roll-up", () => {
    expect(rollUp(drifted).map((w) => w.formatted)).toEqual(["hello", "there", "Good", "bye."]);
  });
});

describe("drifted clip paragraph break", () => {
  // A drifted clip's stand-ins end its paragraph (pairClip), in the track words and in the
  // roll-up alike — where a clip that pairs does. The roll-up used to drop that break.
  it("a drifted clip ends its paragraph in the roll-up as a paired clip does", () => {
    const pairedBreak = rollUp(paired)[1].trailing;
    expect(pairedBreak).toBe("\n");
    expect(rollUp(drifted)[1].trailing).toBe(pairedBreak);
  });

  it("…while the track words already agree", () => {
    expect(formattedWordsForTrack(drifted, alignment)[1].trailing).toBe(formattedWordsForTrack(paired, alignment)[1].trailing);
  });
});

describe("sourceTranscriptText (create-project's source transcript)", () => {
  it("renders the text against the recording's words when it pairs", () => {
    const out = sourceTranscriptText("Hello there. Good bye.", alignment);
    expect(out).toMatchObject({ text: "Hello there. Good bye.", drifted: false });
  });

  it("stands the raw words in when it does not pair — never empty against a real alignment", () => {
    const out = sourceTranscriptText("Hello there.", alignment);
    expect(out.drifted).toBe(true);
    expect(out.text.trim()).toBe("hello there good bye");
  });
});

describe("comp-roundtrip pull tauWords keeps each word's speaker", () => {
  // Pairing copies every ref word's speaker onto the clip word paired with it, so the speaker
  // restore pull used to run after pairing never changed anything. This fails if pairing ever
  // drops a speaker the ref word has.
  it("a paired clip's words carry their ref words' speakers, including a missing one", () => {
    const ref = asSeqWords([
      { bare: "hello", formatted: "hello", trailing: " ", startTime: 0, endTime: 1, speaker: { speakerId: "a" } },
      { bare: "there", formatted: "there", trailing: " ", startTime: 1, endTime: 2 },
      { bare: "good", formatted: "good", trailing: " ", startTime: 2, endTime: 3, speaker: { speakerId: "b" } },
    ] as FormattedWord[]);
    const tau = makeTau({ text: "Hello there, good.\n", mediaRefId: "seq", offset: asTrack(0), duration: 3 });
    const out = tauWords(tau, new Map([["seq", ref]]));
    expect(out.map((w) => w.formatted)).toEqual(["Hello", "there,", "good."]);
    expect(out.map((w) => w.speaker?.speakerId)).toEqual(["a", undefined, "b"]);
  });
});
