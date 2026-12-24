import { describe, it, expect } from "vitest";
import {
  extractWords,
  bareFromFormatted,
  normalizeWord,
  pairTextWithAlignment,
  renderFormattedWords,
} from "../lib/text/formatted-word.js";

// ─── helpers ────────────────────────────────────────────────────────────────

function align(word: string, start: number, end?: number, speaker?: string) {
  return {
    word,
    startTime: start,
    endTime: end ?? start + 0.2,
    ...(speaker ? { speaker: { speakerId: speaker } } : {}),
  };
}

describe("extractWords", () => {
  it("counts the words the pairing does: an apostrophe or a dash alone is none", () => {
    expect(extractWords("Rock ' n’ roll — ‘yes’\nthen")).toEqual(["rock", "n", "roll", "yes", "then"]);
  });
});

// ─── normalizeWord ──────────────────────────────────────────────────────────

describe("normalizeWord", () => {
  it("lowercases", () => {
    expect(normalizeWord("Hello")).toBe("hello");
  });

  it("a word with no ASCII letter is a word; punctuation and symbols are none", () => {
    expect(["日本", "«À»", "Ωμέγα,", "…", "—", "+"].map(normalizeWord)).toEqual(["日本", "à", "ωμέγα", "", "", ""]);
    expect(["日本。", "José,", "“Élan”", "rock-n-roll'", "C++"].map(bareFromFormatted)).toEqual(["日本", "José", "Élan", "rock-n-roll'", "C"]);
    const paired = pairTextWithAlignment("the 日本 word", [align("the", 0), align("日本", 1), align("word", 2)]);
    expect(paired?.map((w) => [w.bare, w.startTime])).toEqual([["the", 0], ["日本", 1], ["word", 2]]);
  });

  it("strips punctuation", () => {
    expect(normalizeWord("hello,")).toBe("hello");
    expect(normalizeWord("world.")).toBe("world");
    expect(normalizeWord("(yeah)")).toBe("yeah");
  });

  it("preserves mid-word apostrophes", () => {
    expect(normalizeWord("It's")).toBe("it's");
    expect(normalizeWord("don't")).toBe("don't");
  });

  it("strips leading apostrophes", () => {
    expect(normalizeWord("'cause")).toBe("cause");
    expect(normalizeWord("'til")).toBe("til");
  });

  it("strips trailing apostrophes", () => {
    expect(normalizeWord("nothin'")).toBe("nothin");
  });

  it("converts smart quotes to ASCII", () => {
    expect(normalizeWord("it\u2019s")).toBe("it's");
  });

  it("returns empty for punctuation-only tokens", () => {
    expect(normalizeWord("...")).toBe("");
    expect(normalizeWord("--")).toBe("");
    expect(normalizeWord(",")).toBe("");
  });
});

// ─── pairTextWithAlignment ──────────────────────────────────────────────────

describe("pairTextWithAlignment", () => {
  // --- T30: Matching text and alignment → succeeds ---
  it("pairs simple text with alignment", () => {
    const alignment = [align("Hello", 0), align("world", 1)];
    const result = pairTextWithAlignment("Hello world", alignment);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ bare: "Hello", formatted: "Hello", startTime: 0 });
    expect(result[1]).toMatchObject({ bare: "world", formatted: "world", startTime: 1 });
  });

  it("preserves punctuation in formatted field", () => {
    const alignment = [align("Oh", 0), align("oh", 1), align("It's", 2)];
    const result = pairTextWithAlignment("Oh, oh. It's", alignment);

    expect(result).toHaveLength(3);
    expect(result[0].formatted).toBe("Oh,");
    expect(result[1].formatted).toBe("oh.");
    expect(result[2].formatted).toBe("It's");
  });

  it("preserves trailing whitespace", () => {
    const alignment = [align("First", 0), align("Second", 1)];
    const result = pairTextWithAlignment("First\nSecond", alignment);

    expect(result[0].trailing).toBe("\n");
    expect(result[1].trailing).toBe("");
  });

  it("handles leading apostrophe matching", () => {
    const alignment = [align("days", 0), align("cause", 1), align("it", 2)];
    const result = pairTextWithAlignment("days 'cause it", alignment);

    expect(result).toHaveLength(3);
    expect(result[1]).toMatchObject({ bare: "cause", formatted: "'cause" });
  });

  it("carries speaker data through", () => {
    const alignment = [align("Hello", 0, 0.2, "speaker-1")];
    const result = pairTextWithAlignment("Hello", alignment);

    expect(result[0].speaker).toEqual({ speakerId: "speaker-1" });
  });

  // --- T34: Punctuation-only token → absorbed into trailing, not an error ---
  it("absorbs punctuation-only tokens into trailing", () => {
    const alignment = [align("Hello", 0), align("world", 1)];
    const result = pairTextWithAlignment("Hello ... world", alignment);

    expect(result).toHaveLength(2);
    expect(result[0].trailing).toBe(" ... ");
    expect(result[1].formatted).toBe("world");
  });

  // --- T35: Empty text + empty alignment → returns [] ---
  it("empty text + empty alignment → returns []", () => {
    const result = pairTextWithAlignment("", []);
    expect(result).toEqual([]);
  });

  // --- T31: Text has extra word → throws with diagnostic ---
  it("throws when text has extra word beyond alignment", () => {
    const alignment = [align("Hello", 0)];
    expect(() => pairTextWithAlignment("Hello world", alignment)).toThrow(
      /beyond end of alignment/
    );
  });

  // --- T32: Alignment has extra word → throws with diagnostic ---
  it("throws when alignment has extra words beyond text", () => {
    const alignment = [align("one", 0), align("two", 1), align("three", 2)];
    expect(() => pairTextWithAlignment("one", alignment)).toThrow(
      /alignment has 2 unmatched/
    );
  });

  // --- T33: Wrong word at position N → throws identifying position N ---
  it("throws identifying wrong word at position N", () => {
    const alignment = [align("hello", 0), align("world", 1), align("end", 2)];
    expect(() => pairTextWithAlignment("hello WRONG end", alignment)).toThrow(
      /position 1/
    );
  });

  // --- T36: Empty text + non-empty alignment → throws ---
  it("throws on empty text with non-empty alignment", () => {
    expect(() => pairTextWithAlignment("", [align("one", 0)])).toThrow(
      /alignment has 1 unmatched word\b/
    );
  });

  // Whitespace-only text (like "\n") with non-empty alignment → throws
  it("throws on whitespace-only text with non-empty alignment", () => {
    expect(() => pairTextWithAlignment("\n", [align("one", 0)])).toThrow(
      /alignment has 1 unmatched word\b/
    );
  });
});

// ─── renderFormattedWords ───────────────────────────────────────────────────

describe("renderFormattedWords", () => {
  it("joins formatted + trailing", () => {
    const words = [
      { bare: "Oh", formatted: "Oh,", startTime: 0, endTime: 0.5, trailing: " " },
      { bare: "oh", formatted: "oh.", startTime: 1, endTime: 1.5, trailing: "\n" },
      { bare: "It's", formatted: "It's", startTime: 2, endTime: 2.5, trailing: "" },
    ];

    expect(renderFormattedWords(words)).toBe("Oh, oh.\nIt's");
  });

  it("handles empty array", () => {
    expect(renderFormattedWords([])).toBe("");
  });
});

// ─── round-trip ─────────────────────────────────────────────────────────────

describe("pair → render round-trip", () => {
  it("reproduces the original formatted text", () => {
    const text = "Oh, oh. It's probably a story that doesn't make any sense.";
    const alignment = [
      align("Oh", 0), align("oh", 1), align("It's", 2), align("probably", 3),
      align("a", 4), align("story", 5), align("that", 6), align("doesn't", 7),
      align("make", 8), align("any", 9), align("sense", 10),
    ];

    const paired = pairTextWithAlignment(text, alignment);
    const rendered = renderFormattedWords(paired);

    expect(rendered).toBe(text);
  });


});
