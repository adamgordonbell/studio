import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { formattedWordsForTrack } from "../lib/resolve-formatted-words";
import { makeTau } from "../lib/doc-helpers";
import type { AlignmentWord, TrackTau } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number): AlignmentWord {
  return { word: w, startTime: start, endTime: end };
}

function audioTau(text: string, offset: number, duration: number): TrackTau {
  return makeTau({ text, mediaRefId: "ref-1", offset: asTrack(offset), duration });
}

function spacerTau(duration: number): TrackTau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

// ─── formattedWordsForTrack ─────────────────────────────────────────────────

describe("formattedWordsForTrack", () => {
  it("single track, no edits — all words paired", () => {
    const taus = [audioTau("Hello, world.", 0, 2)];
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const result = formattedWordsForTrack(taus, asRawWords(alignment));
    expect(result).toEqual([
      { bare: "hello", formatted: "Hello,", startTime: 0, endTime: 1, speaker: undefined, trailing: " " },
      { bare: "world", formatted: "world.", startTime: 1, endTime: 2, speaker: undefined, trailing: "" },
    ]);
  });

  it("word excised by spacer — excluded", () => {
    const taus = [
      audioTau("Hello,", 0, 1),
      spacerTau(1),
      audioTau("world.", 2, 1),
    ];
    const alignment = [
      word("hello", 0, 1),
      word("um", 1, 2),
      word("world", 2, 3),
    ];
    const result = formattedWordsForTrack(taus, asRawWords(alignment));
    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
    expect(result.map(w => w.formatted)).toEqual(["Hello,", "world."]);
  });

  it("multiple audio taus — words from each paired correctly", () => {
    const taus = [
      audioTau("Hello, world.", 0, 2),
      audioTau("Goodbye.", 3, 1),
    ];
    const alignment = [
      word("hello", 0, 1),
      word("world", 1, 2),
      word("goodbye", 3, 4),
    ];
    const result = formattedWordsForTrack(taus, asRawWords(alignment));
    expect(result).toHaveLength(3);
    expect(result.map(w => w.bare)).toEqual(["hello", "world", "goodbye"]);
    expect(result.map(w => w.formatted)).toEqual(["Hello,", "world.", "Goodbye."]);
  });

  it("punctuation-only token — absorbed into trailing", () => {
    const taus = [audioTau("Hello — world.", 0, 2)];
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const result = formattedWordsForTrack(taus, asRawWords(alignment));
    expect(result).toHaveLength(2);
    expect(result[0].formatted).toBe("Hello");
    expect(result[0].trailing).toBe(" — ");
    expect(result[1].formatted).toBe("world.");
    expect(result[1].trailing).toBe("");
  });

  it("empty taus — returns empty", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const result = formattedWordsForTrack([], asRawWords(alignment));
    expect(result).toEqual([]);
  });
});
