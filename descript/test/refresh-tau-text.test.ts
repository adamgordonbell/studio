import { describe, it, expect } from "vitest";
import type { AlignmentWord, FormattedWord } from "../lib/types";
import { subtractTauTextByAlignment } from "../lib/refresh-composition";
import { makeTau } from "../lib/doc-helpers";

/**
 * Tests for subtractTauTextByAlignment using real alignment data from episode 120.
 *
 * The tau text has formatting (punctuation, capitalization).
 * The alignment has bare words with timing.
 * When a word is removed from the resolved alignment (e.g., "um"),
 * the formatted text should drop that word while preserving formatting
 * on the remaining words.
 */

// ─── Real data from ep120 (Kate's track, first 20 words) ───────────────────

const fullAlignment: AlignmentWord[] = [
  { word: "Oh", startTime: 7.305, endTime: 7.525 },
  { word: "oh", startTime: 8.085, endTime: 8.095 },
  { word: "It's", startTime: 8.55, endTime: 8.76 },
  { word: "probably", startTime: 8.76, endTime: 9.06 },
  { word: "a", startTime: 9.06, endTime: 9.12 },
  { word: "story", startTime: 9.12, endTime: 9.33 },
  { word: "that", startTime: 9.33, endTime: 9.45 },
  { word: "doesn't", startTime: 9.45, endTime: 9.63 },
  { word: "make", startTime: 9.63, endTime: 9.75 },
  { word: "any", startTime: 9.75, endTime: 9.9 },
  { word: "sense", startTime: 9.9, endTime: 10.38 },
  { word: "um", startTime: 10.68, endTime: 10.92 },
  { word: "these", startTime: 10.92, endTime: 11.13 },
  { word: "days", startTime: 11.13, endTime: 11.37 },
  { word: "cause", startTime: 11.4, endTime: 11.49 },
  { word: "it", startTime: 11.49, endTime: 11.61 },
  { word: "was", startTime: 11.61, endTime: 11.7 },
  { word: "over", startTime: 11.7, endTime: 11.91 },
  { word: "30", startTime: 11.91, endTime: 12.15 },
  { word: "years", startTime: 12.15, endTime: 12.39 },
];

const formattedText =
  "Oh, oh. It's probably a story that doesn't make any sense, um, these days 'cause it was over 30 years\n";

// Pre-computed formattedWords matching the formatted text + alignment timing
const fullFormattedWords: FormattedWord[] = [
  { bare: "Oh", formatted: "Oh,", startTime: 7.305, endTime: 7.525, trailing: " " },
  { bare: "oh", formatted: "oh.", startTime: 8.085, endTime: 8.095, trailing: " " },
  { bare: "It's", formatted: "It's", startTime: 8.55, endTime: 8.76, trailing: " " },
  { bare: "probably", formatted: "probably", startTime: 8.76, endTime: 9.06, trailing: " " },
  { bare: "a", formatted: "a", startTime: 9.06, endTime: 9.12, trailing: " " },
  { bare: "story", formatted: "story", startTime: 9.12, endTime: 9.33, trailing: " " },
  { bare: "that", formatted: "that", startTime: 9.33, endTime: 9.45, trailing: " " },
  { bare: "doesn't", formatted: "doesn't", startTime: 9.45, endTime: 9.63, trailing: " " },
  { bare: "make", formatted: "make", startTime: 9.63, endTime: 9.75, trailing: " " },
  { bare: "any", formatted: "any", startTime: 9.75, endTime: 9.9, trailing: " " },
  { bare: "sense", formatted: "sense,", startTime: 9.9, endTime: 10.38, trailing: " " },
  { bare: "um", formatted: "um,", startTime: 10.68, endTime: 10.92, trailing: " " },
  { bare: "these", formatted: "these", startTime: 10.92, endTime: 11.13, trailing: " " },
  { bare: "days", formatted: "days", startTime: 11.13, endTime: 11.37, trailing: " " },
  { bare: "cause", formatted: "'cause", startTime: 11.4, endTime: 11.49, trailing: " " },
  { bare: "it", formatted: "it", startTime: 11.49, endTime: 11.61, trailing: " " },
  { bare: "was", formatted: "was", startTime: 11.61, endTime: 11.7, trailing: " " },
  { bare: "over", formatted: "over", startTime: 11.7, endTime: 11.91, trailing: " " },
  { bare: "30", formatted: "30", startTime: 11.91, endTime: 12.15, trailing: " " },
  { bare: "years", formatted: "years", startTime: 12.15, endTime: 12.39, trailing: "\n" },
];

function makeSampleTau(text: string) {
  return makeTau({
    text,
    mediaRefId: "ref-1",
    offset: 7.0,
    duration: 6.0, // covers 7.0 - 13.0
  });
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("subtractTauTextByAlignment — real ep120 data", () => {
  it("no-op when resolved alignment has all words", () => {
    const tau = makeSampleTau(formattedText);
    const result = subtractTauTextByAlignment(tau, fullAlignment, fullFormattedWords);
    // All words present in resolved — text should render back with formatting preserved
    expect(result.text.string).toContain("Oh,");
    expect(result.text.string).toContain("oh.");
    expect(result.text.string).toContain("years");
  });

  it("removes 'um' while preserving surrounding formatting", () => {
    const tau = makeSampleTau(formattedText);
    const resolved = fullAlignment.filter(w => w.word !== "um");
    const result = subtractTauTextByAlignment(tau, resolved, fullFormattedWords);

    // "um" should be gone
    expect(result.text.string).not.toMatch(/\bum\b/);
    // Surrounding words should keep their formatting
    expect(result.text.string).toContain("sense,");
    expect(result.text.string).toContain("these");
    expect(result.text.string).toContain("Oh,");
    expect(result.text.string).toContain("years");
  });

  it("removes multiple filler words", () => {
    const tau = makeSampleTau(formattedText);
    const resolved = fullAlignment.filter(
      w => w.word !== "um" && w.word !== "sense"
    );
    const result = subtractTauTextByAlignment(tau, resolved, fullFormattedWords);

    expect(result.text.string).not.toMatch(/\bum\b/);
    expect(result.text.string).not.toMatch(/\bsense\b/);
    expect(result.text.string).toContain("Oh,");
    expect(result.text.string).toContain("any");
    expect(result.text.string).toContain("these");
    expect(result.text.string).toContain("years");
  });

  it("returns newline when all words removed", () => {
    const tau = makeSampleTau(formattedText);
    const result = subtractTauTextByAlignment(tau, [], fullFormattedWords);
    expect(result.text.string).toBe("\n");
  });

  it("skips spacer taus", () => {
    const tau = makeTau({ text: "\n", duration: 0.5, gain: 0, suppressAutoMerge: true });
    const result = subtractTauTextByAlignment(tau, fullAlignment, fullFormattedWords);
    expect(result).toBe(tau);
  });

  it("skips script clips", () => {
    const tau = makeTau({ text: "narration text", duration: 1, isScriptClip: true });
    const result = subtractTauTextByAlignment(tau, fullAlignment, fullFormattedWords);
    expect(result).toBe(tau);
  });

  it("preserves tau id and audioSegment after refresh", () => {
    const tau = makeSampleTau(formattedText);
    const resolved = fullAlignment.filter(w => w.word !== "um");
    const result = subtractTauTextByAlignment(tau, resolved, fullFormattedWords);
    expect(result.id).toBe(tau.id);
    expect(result.audioSegment).toEqual(tau.audioSegment);
  });
});
