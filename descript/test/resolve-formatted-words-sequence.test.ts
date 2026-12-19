import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { formattedWordsForTrack, formattedWordsForSequence, remapToSequenceTime } from "../lib/resolve-formatted-words";
import { makeTau } from "../lib/doc-helpers";
import type { AlignmentWord, Tau } from "../lib/types";
import { sliceFormattedWords } from "../lib/text/resolve-formatted-words";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speaker?: string): AlignmentWord {
  return {
    word: w, startTime: start, endTime: end,
    ...(speaker ? { speaker: { speakerId: speaker } } : {}),
  };
}

function audioTau(text: string, mediaRefId: string, offset: number, duration: number): Tau {
  return makeTau({ text, mediaRefId, offset, duration });
}

function spacerTau(duration: number): Tau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

function blockedTau(text: string, mediaRefId: string, offset: number, duration: number): Tau {
  const tau = audioTau(text, mediaRefId, offset, duration);
  tau.isBlocked = true;
  return tau;
}

/** Compute per-track formattedWords from taus + alignment (convenience). */
function trackFW(taus: Tau[], alignment: AlignmentWord[]): import("../lib/text-layer.js").TrackWord[] {
  return formattedWordsForTrack(taus, asRawWords(alignment));
}

// ─── formattedWordsForSequence ──────────────────────────────────────────────

describe("formattedWordsForSequence", () => {
  // ─── Simultaneous tracks ──────────────────────────────────────────────

  it("two tracks, overlapping — duration fallback deduplicates", () => {
    const tausA = [audioTau("Hello, world.", "refA", 0, 2)];
    const tausB = [audioTau("Yeah.", "refB", 0.5, 1)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A"), word("world", 1, 2, "A")]);
    const fwB = trackFW(tausB, [word("yeah", 0.5, 1.5, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    // "yeah" (1s) overlaps "hello" (1s) — equal duration tie, earlier wins.
    // Without energy data, duration fallback matches Descript F:213.
    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
  });

  it("spacer at track removes word from sequence", () => {
    const tausA = [audioTau("Hello, world.", "refA", 0, 2)];
    const tausB = [spacerTau(1)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A"), word("world", 1, 2, "A")]);
    // Track B: spacer covers "yeah" — formattedWordsForTrack excludes it
    const fwB = trackFW(tausB, [word("yeah", 0.5, 1.5, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
  });

  it("single track — all words present", () => {
    const taus = [audioTau("Hello, world.", "refA", 0, 2)];
    const fw = trackFW(taus, [word("hello", 0, 1), word("world", 1, 2)]);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);

    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
    expect(result.map(w => w.formatted)).toEqual(["Hello,", "world."]);
  });

  it("all words removed from one track — only other track's words", () => {
    const tausA = [audioTau("Hello, world.", "refA", 0, 2)];
    const tausB = [spacerTau(2)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A"), word("world", 1, 2, "A")]);
    const fwB = trackFW(tausB, [word("yeah", 0.5, 1.5, "B"), word("right", 1.5, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
  });

  it("all tracks blocked or spacered — empty result", () => {
    const tausA = [blockedTau("Hello,", "refA", 0, 1)];
    const tausB = [spacerTau(1)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A")]);
    const fwB = trackFW(tausB, [word("world", 1, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    expect(result).toEqual([]);
  });

  it("no tracks — returns empty", () => {
    expect(formattedWordsForSequence([])).toEqual([]);
  });

  it("speaker changes produce newline in trailing", () => {
    const tausA = [audioTau("Hello, world.", "refA", 0, 3)];
    const tausB = [spacerTau(1), audioTau("Yeah.", "refB", 1, 1)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A"), word("world", 2, 3, "A")]);
    const fwB = trackFW(tausB, [word("yeah", 1, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    expect(result[0].trailing).toBe("\n"); // A→B
    expect(result[1].trailing).toBe("\n"); // B→A
    expect(result[2].trailing).toBe("");   // last
  });

  it("sequence words sliceable by composition tau offset", () => {
    const taus = [audioTau("Hello, world, goodbye.", "refA", 0, 3)];
    const fw = trackFW(taus, [word("hello", 0, 1), word("world", 1, 2), word("goodbye", 2, 3)]);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);
    expect(result).toHaveLength(3);

    const sliced = sliceFormattedWords(result, 1, 1);
    expect(sliced).toHaveLength(1);
    expect(sliced[0].bare).toBe("world");
  });

  it("preserves formatting from track tau text", () => {
    const taus = [audioTau("Hello, world.", "refA", 0, 2)];
    const fw = trackFW(taus, [word("hello", 0, 1), word("world", 1, 2)]);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);

    expect(result[0].formatted).toBe("Hello,");
    expect(result[1].formatted).toBe("world.");
  });

  // ─── Non-simultaneous tracks ──────────────────────────────────────────

  it("non-simultaneous: Track B words have sequence-time coordinates", () => {
    const tausA = [audioTau("Hello, beautiful world.", "refA", 0, 3)];
    // Track B: 3s spacer then audio at source offset 0 — places audio at sequence time 3
    const tausB = [spacerTau(3), audioTau("Goodbye friend.", "refB", 0, 2)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A"), word("beautiful", 1, 2, "A"), word("world", 2, 3, "A")]);
    const fwB = trackFW(tausB, [word("goodbye", 0, 1, "B"), word("friend", 1, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    expect(result).toHaveLength(5);
    expect(result.map(w => w.bare)).toEqual(["hello", "beautiful", "world", "goodbye", "friend"]);

    // Track B words in sequence time (3-5s), not source time (0-2s)
    expect(result[3].startTime).toBe(3);
    expect(result[3].endTime).toBe(4);
    expect(result[4].startTime).toBe(4);
    expect(result[4].endTime).toBe(5);
  });

  it("non-simultaneous: composition tau at shifted offset finds correct word", () => {
    const tausA = [audioTau("Hello.", "refA", 0, 1)];
    const tausB = [spacerTau(1), audioTau("Goodbye friend.", "refB", 0, 2)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A")]);
    const fwB = trackFW(tausB, [word("goodbye", 0, 1, "B"), word("friend", 1, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    // Composition tau at offset=2, duration=1 → should find "friend"
    const sliced = sliceFormattedWords(result, 2, 1);
    expect(sliced).toHaveLength(1);
    expect(sliced[0].bare).toBe("friend");
    expect(sliced[0].startTime).toBe(2);
  });

  it("non-simultaneous: spacer on shifted track removes word at correct sequence time", () => {
    const tausA = [audioTau("Hello.", "refA", 0, 1)];
    // Track B: 1s spacer (to place after A), then another spacer removing "goodbye" (source 0-1),
    // then audio for "friend" (source 1-2)
    const tausB = [spacerTau(1), spacerTau(1), audioTau("Friend.", "refB", 1, 1)];
    const fwA = trackFW(tausA, [word("hello", 0, 1, "A")]);
    const fwB = trackFW(tausB, [word("goodbye", 0, 1, "B"), word("friend", 1, 2, "B")]);

    const result = formattedWordsForSequence([
      { formattedWords: fwA, taus: tausA },
      { formattedWords: fwB, taus: tausB },
    ]);

    // "goodbye" removed by spacer, "friend" survives at sequence time 2-3
    expect(result.map(w => w.bare)).toEqual(["hello", "friend"]);
    expect(result.find(w => w.bare === "friend")!.startTime).toBe(2);
  });

  it("non-simultaneous: does not mutate input track data", () => {
    const taus = [spacerTau(3), audioTau("Goodbye.", "refB", 0, 1)];
    const fw = trackFW(taus, [word("goodbye", 0, 1, "B")]);

    formattedWordsForSequence([{ formattedWords: fw, taus }]);

    // Original should not be mutated
    expect(fw[0].startTime).toBe(0);
    expect(fw[0].endTime).toBe(1);
  });

  // ─── Out-of-order and multi-tau tracks ────────────────────────────────

  it("out-of-order taus with spacers: second tau references earlier source time", () => {
    // Track plays source 5-8, then spacer, then source 0-3 (reversed order)
    // The spacer between clips signals non-trivial arrangement → triggers remapping
    const taus = [
      audioTau("Goodbye world.", "refA", 5, 3),
      spacerTau(0.001), // minimal spacer signals this isn't a simple co-timed track
      audioTau("Hello friend.", "refA", 0, 3),
    ];
    const alignment = [
      word("hello", 0, 1, "A"), word("friend", 1, 3, "A"),
      word("goodbye", 5, 6, "A"), word("world", 6, 8, "A"),
    ];
    const fw = trackFW(taus, alignment);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);

    // "goodbye"/"world" at position 0-3, "hello"/"friend" at ~3-6
    expect(result.map(w => w.bare)).toEqual(["goodbye", "world", "hello", "friend"]);
    expect(result[0].startTime).toBeCloseTo(0, 2);   // source 5 → position 0 + (5-5) = 0
    expect(result[1].startTime).toBeCloseTo(1, 2);   // source 6 → position 0 + (6-5) = 1
    expect(result[2].startTime).toBeCloseTo(3, 2);   // source 0 → position ~3.001 + (0-0) ≈ 3
    expect(result[3].startTime).toBeCloseTo(4, 2);   // source 1 → ~3.001 + (1-0) ≈ 4
  });

  it("edited track: spacer between audio taus with matching source gap", () => {
    // Source 0-2, spacer 2s (removing source 2-4), source 4-6
    // Spacer has same duration as removed range → source time = sequence time
    const taus = [
      audioTau("Hello world.", "refA", 0, 2),
      spacerTau(2),
      audioTau("Goodbye friend.", "refA", 4, 2),
    ];
    const alignment = [
      word("hello", 0, 1, "A"), word("world", 1, 2, "A"),
      word("goodbye", 4, 5, "A"), word("friend", 5, 6, "A"),
    ];
    const fw = trackFW(taus, alignment);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);

    // With matching spacer, source time = sequence time
    expect(result.map(w => w.bare)).toEqual(["hello", "world", "goodbye", "friend"]);
    expect(result[0].startTime).toBe(0);
    expect(result[2].startTime).toBe(4);
  });

  it("edited track: spacer shorter than source gap shifts later words", () => {
    // Source 0-2, spacer 1s (shorter than source gap 2-4), source 4-6
    // Tau at source 4-6 is at position 3 (2+1), not 4
    const taus = [
      audioTau("Hello world.", "refA", 0, 2),
      spacerTau(1),
      audioTau("Goodbye friend.", "refA", 4, 2),
    ];
    const alignment = [
      word("hello", 0, 1, "A"), word("world", 1, 2, "A"),
      word("goodbye", 4, 5, "A"), word("friend", 5, 6, "A"),
    ];
    const fw = trackFW(taus, alignment);

    const result = formattedWordsForSequence([{ formattedWords: fw, taus }]);

    expect(result.map(w => w.bare)).toEqual(["hello", "world", "goodbye", "friend"]);
    expect(result[0].startTime).toBe(0);  // source 0 → position 0
    expect(result[1].startTime).toBe(1);  // source 1 → position 1
    expect(result[2].startTime).toBe(3);  // source 4 → position 3 + (4-4) = 3
    expect(result[3].startTime).toBe(4);  // source 5 → position 3 + (5-4) = 4
  });
});

// ─── remapToSequenceTime ────────────────────────────────────────────────────

describe("remapToSequenceTime", () => {
  it("identity for single tau at offset=0", () => {
    const taus = [audioTau("Hello.", "refA", 0, 2)];
    const fw = trackFW(taus, [word("hello", 0, 1), word("world", 1, 2)]);

    const result = remapToSequenceTime(fw, taus);

    // Should return same array (fast path, no allocation)
    expect(result).toBe(fw);
  });

  it("empty words returns empty", () => {
    const result = remapToSequenceTime([], [audioTau(".", "refA", 0, 1)]);
    expect(result).toEqual([]);
  });

  it("speed=2 compresses time within tau", () => {
    const tau = makeTau({ text: "Hello world.", mediaRefId: "refA", offset: 0, duration: 4 });
    tau.audioSegment!.speed = 2;
    const taus = [tau];
    const fw = trackFW(taus, [word("hello", 0, 2, "A"), word("world", 2, 4, "A")]);

    const result = remapToSequenceTime(fw, taus);

    // speed=2: source 0-4 maps to rendered 0-2
    expect(result[0].startTime).toBe(0);
    expect(result[0].endTime).toBe(1);   // source 2 / speed 2 = 1
    expect(result[1].startTime).toBe(1);
    expect(result[1].endTime).toBe(2);   // source 4 / speed 2 = 2
  });

  it("spacer before audio shifts words forward", () => {
    const taus = [spacerTau(5), audioTau("Hello.", "refA", 0, 1)];
    const fw = trackFW(taus, [word("hello", 0, 1, "A")]);

    const result = remapToSequenceTime(fw, taus);

    expect(result[0].startTime).toBe(5);
    expect(result[0].endTime).toBe(6);
  });

  it("negative shift: audio placed earlier than source time", () => {
    // Source 176-300, placed at position 135.6 (like 120-seqence Copy-2 Adam track)
    const taus = [spacerTau(135.636), audioTau("Hello world.", "refA", 176, 124)];
    const fw = trackFW(taus, [word("hello", 176, 200, "A"), word("world", 200, 300, "A")]);

    const result = remapToSequenceTime(fw, taus);

    // source 176 → pos 135.636 + (176-176) = 135.636
    expect(result[0].startTime).toBeCloseTo(135.636, 2);
    // source 200 → pos 135.636 + (200-176) = 159.636
    expect(result[1].startTime).toBeCloseTo(159.636, 2);
  });

  it("PURE CUTS (no spacer between clips) remap — the old no-spacers heuristic missed this", () => {
    // Two adjacent audio taus, NO spacer: source [5,10) is removed by a plain cut.
    // The old test ("has spacers? else identity") left the post-cut words at source
    // time, displacing them by the 5s cut. The mapping-based check catches it.
    const taus = [
      audioTau("hello world", "refA", 0, 5),
      audioTau("goodbye now", "refA", 10, 5),
    ];
    const fw = trackFW(taus, [
      word("hello", 0, 2, "A"), word("world", 2, 4, "A"),
      word("goodbye", 10, 12, "A"), word("now", 12, 14, "A"),
    ]);

    const result = remapToSequenceTime(fw, taus);

    expect(result).not.toBe(fw); // NOT the identity fast-path
    // first clip: outStart 0 == srcStart 0 → unchanged
    expect(result.find(w => w.bare === "hello")!.startTime).toBeCloseTo(0, 3);
    // second clip: position 5, source 10 → seq 5; source 12 → seq 7
    expect(result.find(w => w.bare === "goodbye")!.startTime).toBeCloseTo(5, 3);
    expect(result.find(w => w.bare === "now")!.startTime).toBeCloseTo(7, 3);
  });

  it("a word whose clip starts a few ms into it plays at the clip's start, not at source time", () => {
    // ep124 "frustrating": a spread put a spacer before the clip and its head trims 30 ms into
    // the word. Matched by start, no clip held it and it stayed at source time, 10 s early.
    const taus = [
      audioTau("remember", "refA", 0, 5),
      spacerTau(10),
      audioTau("frustrating okay", "refA", 5.03, 5),
    ];
    const fw = trackFW(taus, [word("remember", 1, 2, "A"), word("frustrating", 5, 5.6, "A"), word("okay", 6, 6.5, "A")]);
    const result = remapToSequenceTime(fw, taus);
    const f = result.find(w => w.bare === "frustrating")!;
    expect(f.startTime).toBeCloseTo(15, 3);
    expect(f.endTime).toBeCloseTo(15.57, 3);
    expect(result.find(w => w.bare === "okay")!.startTime).toBeCloseTo(15.97, 3);
  });

  it("a track's first clip plays at 0 even when it starts partway into the recording", () => {
    // Clips play back to back from 0 (the app's roll-up places words this way). This used to be
    // treated as co-timed identity, leaving the words 2 s late.
    const taus = [audioTau("hello world", "refA", 2, 2)];
    const fw = trackFW(taus, [word("hello", 2, 2.5, "A"), word("world", 3, 3.5, "A")]);
    const result = remapToSequenceTime(fw, taus);
    expect(result.map(w => w.startTime)).toEqual([0, 1]);
  });

  it("a gap in front keeps a mid-recording clip at its recording time (identity, same array)", () => {
    const taus = [spacerTau(2), audioTau("hello world", "refA", 2, 2)];
    const fw = trackFW(taus, [word("hello", 2, 2.5, "A"), word("world", 3, 3.5, "A")]);
    expect(remapToSequenceTime(fw, taus)).toBe(fw);
  });

  it("co-timed single tau at source offset 0 stays identity (same array, no allocation)", () => {
    const taus = [audioTau("Hello world.", "refA", 0, 4)];
    const fw = trackFW(taus, [word("hello", 0, 2, "A"), word("world", 2, 4, "A")]);
    expect(remapToSequenceTime(fw, taus)).toBe(fw);
  });
});

// ─── Real-world patterns from 120-seqence project ───────────────────────────

describe("real-world: 120-seqence patterns", () => {
  it("Sequence 2 (Copy): reordered Kate clips with shifted Adam", () => {
    // Kate: source 13→5.4→17.7 (out of order with spacers)
    // Tau text must match alignment bare words for pairing to succeed
    const kateTaus = [
      audioTau("needed dial", "refK", 13, 4.7),
      spacerTau(3.817),
      audioTau("oh its probably", "refK", 5.4, 7.7),
      spacerTau(0.855),
      audioTau("and you could", "refK", 17.7, 2.3),
    ];
    const kateAlign = [
      word("oh", 5.4, 6, "K"), word("its", 6, 7, "K"), word("probably", 7, 8, "K"),
      word("needed", 13, 14, "K"), word("dial", 14, 15, "K"),
      word("and", 17.7, 18, "K"), word("you", 18, 19, "K"), word("could", 19, 20, "K"),
    ];
    const kateFW = trackFW(kateTaus, kateAlign);

    // Adam: 21s spacer then audio from source 2.5
    const adamTaus = [
      spacerTau(20.891),
      audioTau("yeah how", "refA", 2.5, 5),
    ];
    const adamAlign = [
      word("yeah", 2.5, 3, "A"), word("how", 3, 4, "A"),
    ];
    const adamFW = trackFW(adamTaus, adamAlign);

    const result = formattedWordsForSequence([
      { formattedWords: kateFW, taus: kateTaus },
      { formattedWords: adamFW, taus: adamTaus },
    ]);

    // Kate tau[0]: source 13-15 → position 0 + (src - 13)
    const needed = result.find(w => w.bare === "needed")!;
    expect(needed.startTime).toBeCloseTo(0 + (13 - 13), 1); // = 0
    const dial = result.find(w => w.bare === "dial")!;
    expect(dial.startTime).toBeCloseTo(0 + (14 - 13), 1); // = 1

    // Kate tau[2]: source 5.4-13 → position 8.509 + (src - 5.4)
    const oh = result.find(w => w.bare === "oh")!;
    expect(oh.startTime).toBeCloseTo(8.509, 1); // 8.509 + (5.4-5.4) = 8.509
    const probably = result.find(w => w.bare === "probably")!;
    expect(probably.startTime).toBeCloseTo(8.509 + (7 - 5.4), 1); // ≈ 10.1

    // Kate tau[4]: position = 4.7 + 3.817 + 7.7 + 0.855 = 17.072
    const andWord = result.find(w => w.bare === "and")!;
    expect(andWord.startTime).toBeCloseTo(17.072, 1); // ≈ 17.1

    // Adam: source 2.5+ → position 20.891 + (src - 2.5)
    const yeah = result.find(w => w.bare === "yeah")!;
    expect(yeah.startTime).toBeCloseTo(20.891, 1); // ≈ 20.9
  });

  it("Sequence 3 (Copy-1): non-simultaneous consecutive", () => {
    // Kate: 15.5s spacer, then full recording
    const kateTaus = [
      spacerTau(15.467),
      audioTau("Oh its.", "refK", 0, 10),
    ];
    const kateAlign = [word("oh", 0, 1, "K"), word("its", 1, 2, "K")];
    const kateFW = trackFW(kateTaus, kateAlign);

    // Adam: 426.7s spacer, then full recording
    const adamTaus = [
      spacerTau(426.731),
      audioTau("Yeah how.", "refA", 0, 10),
    ];
    const adamAlign = [word("yeah", 0, 1, "A"), word("how", 1, 2, "A")];
    const adamFW = trackFW(adamTaus, adamAlign);

    const result = formattedWordsForSequence([
      { formattedWords: kateFW, taus: kateTaus },
      { formattedWords: adamFW, taus: adamTaus },
    ]);

    // Kate at ~15.5s, Adam at ~426.7s — fully separated
    expect(result).toHaveLength(4);
    expect(result[0].bare).toBe("oh");
    expect(result[0].startTime).toBeCloseTo(15.467, 2);
    expect(result[2].bare).toBe("yeah");
    expect(result[2].startTime).toBeCloseTo(426.731, 2);
  });

  it("Sequence 4 (Copy-2): cross-track audio ref with negative shift", () => {
    // Kate's track: first 122.8s, then spacer
    const kateTaus = [
      audioTau("Oh its.", "refK", 0, 5),
      spacerTau(177.25),
    ];
    const kateAlign = [word("oh", 0, 1, "K"), word("its", 1, 3, "K")];
    const kateFW = trackFW(kateTaus, kateAlign);

    // "Adam's" track: actually references Kate's audio (refK) at source 176+
    const adamTaus = [
      spacerTau(135.636),
      audioTau("You change.", "refK", 176, 5),
    ];
    // Alignment from Kate's mediaRef at those times
    const adamAlign = [word("you", 176, 177, "K"), word("change", 177, 179, "K")];
    const adamFW = trackFW(adamTaus, adamAlign);

    const result = formattedWordsForSequence([
      { formattedWords: kateFW, taus: kateTaus },
      { formattedWords: adamFW, taus: adamTaus },
    ]);

    // Kate: source 0-3 at position 0 (identity, no spacer before audio)
    expect(result.find(w => w.bare === "oh")!.startTime).toBeCloseTo(0, 2);

    // "Adam" track: source 176 → position 135.636 + (176-176) = 135.636
    expect(result.find(w => w.bare === "you")!.startTime).toBeCloseTo(135.636, 2);
    expect(result.find(w => w.bare === "change")!.startTime).toBeCloseTo(136.636, 2);
  });
});
