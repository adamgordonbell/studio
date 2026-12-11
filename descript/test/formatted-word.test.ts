import { describe, it, expect } from "vitest";
import {
  normalizeWord,
  pairTextWithAlignment,
  mergeFormattedWords,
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

// ─── normalizeWord ──────────────────────────────────────────────────────────

describe("normalizeWord", () => {
  it("lowercases", () => {
    expect(normalizeWord("Hello")).toBe("hello");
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

// ─── mergeFormattedWords ────────────────────────────────────────────────────

describe("mergeFormattedWords", () => {
  it("interleaves two tracks by startTime", () => {
    const kate = [
      { bare: "Oh", formatted: "Oh,", startTime: 7, endTime: 7.5, speaker: { speakerId: "kate" }, trailing: " " },
      { bare: "it's", formatted: "it's", startTime: 8, endTime: 8.5, speaker: { speakerId: "kate" }, trailing: "" },
    ];
    const adam = [
      { bare: "Yeah", formatted: "Yeah.", startTime: 3, endTime: 3.5, speaker: { speakerId: "adam" }, trailing: " " },
      { bare: "How", formatted: "How", startTime: 4, endTime: 4.5, speaker: { speakerId: "adam" }, trailing: "" },
    ];

    const merged = mergeFormattedWords(kate, adam);

    expect(merged).toHaveLength(4);
    // Adam first (earlier timestamps)
    expect(merged[0].formatted).toBe("Yeah.");
    expect(merged[1].formatted).toBe("How");
    // Kate after
    expect(merged[2].formatted).toBe("Oh,");
    expect(merged[3].formatted).toBe("it's");
  });

  it("inserts paragraph breaks at speaker changes", () => {
    const kate = [
      { bare: "Oh", formatted: "Oh", startTime: 7, endTime: 7.5, speaker: { speakerId: "kate" }, trailing: " " },
    ];
    const adam = [
      { bare: "Yeah", formatted: "Yeah", startTime: 3, endTime: 3.5, speaker: { speakerId: "adam" }, trailing: " " },
    ];

    const merged = mergeFormattedWords(adam, kate);

    // Adam's word gets \n trailing (speaker change to Kate after)
    expect(merged[0].trailing).toBe("\n");
    // Kate's word is last — no trailing
    expect(merged[1].trailing).toBe("");
  });

  it("does not insert paragraph break when same speaker", () => {
    const words = [
      { bare: "one", formatted: "one", startTime: 0, endTime: 0.5, speaker: { speakerId: "a" }, trailing: " " },
      { bare: "two", formatted: "two", startTime: 1, endTime: 1.5, speaker: { speakerId: "a" }, trailing: "" },
    ];

    const merged = mergeFormattedWords(words);

    expect(merged[0].trailing).toBe(" ");
  });

  it("handles single track (no-op merge)", () => {
    const words = [
      { bare: "Hello", formatted: "Hello", startTime: 0, endTime: 0.5, trailing: " " },
      { bare: "world", formatted: "world", startTime: 1, endTime: 1.5, trailing: "" },
    ];

    const merged = mergeFormattedWords(words);

    expect(merged).toHaveLength(2);
    expect(renderFormattedWords(merged)).toBe("Hello world");
  });
});

// ─── overlap dedup ─────────────────────────────────────────────────────────
//
// Tests for the simultaneous-speech deduplication in mergeFormattedWords.
// Mirrors Descript's client-side algorithm (58349.js function F, module
// 91744 IR/Wx). See the block comment in formatted-word.ts for full details.

describe("mergeFormattedWords — overlap dedup", () => {
  // Helper: build a FormattedWord with optional energy fields
  function fw(
    bare: string, start: number, end: number, speaker: string,
    opts?: { energy?: number; otherTrackEnergy?: number; trackIndex?: number },
  ) {
    return {
      bare, formatted: bare, startTime: start, endTime: end,
      speaker: { speakerId: speaker }, trailing: " ",
      ...opts,
    };
  }

  // ── Energy-based dedup (primary path) ─────────────────────────────────

  it("energy: higher energy word survives overlap", () => {
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 5000, otherTrackEnergy: 200 })],
      [fw("yeah", 0.5, 1.5, "B", { energy: 200, otherTrackEnergy: 5000 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello"]);
  });

  it("energy: both words survive when each track is louder in its own range", () => {
    // A is louder at 0-1, B is louder at 0.5-1.5
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 5000, otherTrackEnergy: 200 })],
      [fw("yeah", 0.5, 1.5, "B", { energy: 3000, otherTrackEnergy: 500 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello", "yeah"]);
  });

  it("energy: silence threshold — both below 65, both kept", () => {
    // Both tracks have very low energy (< 65) → both treated as silence → both kept.
    // Descript's IR returns "OrderedSame" and the current winner holds per time slice.
    // In our per-word filter, both words independently pass (both are silence).
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 30, otherTrackEnergy: 20, trackIndex: 0 })],
      [fw("yeah", 0.5, 1.5, "B", { energy: 20, otherTrackEnergy: 30, trackIndex: 1 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello", "yeah"]);
  });

  it("energy: exact equal → both kept", () => {
    // Equal energy on own track and other track → both words pass the filter.
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 1000, otherTrackEnergy: 1000, trackIndex: 0 })],
      [fw("yeah", 0.5, 1.5, "B", { energy: 1000, otherTrackEnergy: 1000, trackIndex: 1 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello", "yeah"]);
  });

  // ── Duration fallback (no energy) ─────────────────────────────────────

  it("no energy: longer duration word survives overlap", () => {
    const result = mergeFormattedWords(
      [fw("hello", 0, 2, "A")],   // 2s
      [fw("yeah", 0.5, 1, "B")],  // 0.5s
    );
    expect(result.map(w => w.bare)).toEqual(["hello"]);
  });

  it("no energy: shorter word dropped even if earlier", () => {
    const result = mergeFormattedWords(
      [fw("uh", 0, 0.3, "A")],    // 0.3s
      [fw("hello", 0, 2, "B")],   // 2s
    );
    expect(result.map(w => w.bare)).toEqual(["hello"]);
  });

  it("no energy: equal duration → tie → earlier word wins", () => {
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A")],
      [fw("yeah", 0.5, 1.5, "B")],  // same 1s duration
    );
    // "hello" is earlier in sorted order, wins tie
    expect(result.map(w => w.bare)).toEqual(["hello"]);
  });

  // ── No overlap → no dedup ─────────────────────────────────────────────

  it("non-overlapping words from different speakers: all kept", () => {
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 5000, otherTrackEnergy: 0 })],
      [fw("yeah", 2, 3, "B", { energy: 3000, otherTrackEnergy: 0 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello", "yeah"]);
  });

  it("overlapping words from SAME speaker: all kept (no cross-speaker dedup)", () => {
    const result = mergeFormattedWords(
      [fw("hello", 0, 1, "A", { energy: 5000, otherTrackEnergy: 200 })],
      [fw("world", 0.5, 1.5, "A", { energy: 3000, otherTrackEnergy: 200 })],
    );
    expect(result.map(w => w.bare)).toEqual(["hello", "world"]);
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

  it("reproduces multi-speaker interleaved text", () => {
    const kateText = "Oh, it's fine.";
    const adamText = "Yeah. How?";
    const kateAlign = [
      align("Oh", 5, 5.5, "kate"), align("it's", 6, 6.5, "kate"), align("fine", 7, 7.5, "kate"),
    ];
    const adamAlign = [
      align("Yeah", 1, 1.5, "adam"), align("How", 2, 2.5, "adam"),
    ];

    const katePaired = pairTextWithAlignment(kateText, kateAlign);
    const adamPaired = pairTextWithAlignment(adamText, adamAlign);
    const merged = mergeFormattedWords(katePaired, adamPaired);
    const rendered = renderFormattedWords(merged);

    // Adam first (earlier), then newline at speaker change, then Kate
    expect(rendered).toBe("Yeah. How?\nOh, it's fine.");
  });
});
