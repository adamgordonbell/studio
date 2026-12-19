import { describe, it, expect } from "vitest";
import { asSeqWords } from "../lib/text-layer.js";
import {
  resolvedAlignmentForTrack,
  resolvedAlignmentForSequence,
  activeWordsInRange,
  subtractTauTextByAlignment,
  refreshComposition,
} from "../lib/refresh-composition";
import { makeTau } from "../lib/doc-helpers";
import type { AlignmentWord, FormattedWord, Tau, Composition } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number): AlignmentWord {
  return { word: w, startTime: start, endTime: end };
}

function audioTau(text: string, offset: number, duration: number): Tau {
  return makeTau({ text, mediaRefId: "ref-1", offset, duration });
}

function spacerTau(duration: number): Tau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

function makeComposition(taus: Tau[]): Composition {
  return {
    id: "comp-1",
    name: "test",
    timeline: {
      id: "tl-1",
      superTau: { taus },
      noAudioTrack: { id: "no-audio", components: [] },
      cards: { id: "cards", components: [] },
    },
  } as unknown as Composition;
}

function fw(bare: string, formatted: string, start: number, end: number, trailing = " "): FormattedWord {
  return { bare, formatted, startTime: start, endTime: end, trailing };
}

// ─── resolvedAlignmentForTrack ──────────────────────────────────────────────

describe("resolvedAlignmentForTrack", () => {
  const alignment = [
    word("hello", 0, 0.5),
    word("um", 0.6, 0.8),
    word("world", 1.0, 1.5),
    word("foo", 2.0, 2.5),
  ];

  it("returns all words when one tau covers everything", () => {
    const taus = [audioTau("hello um world foo", 0, 3)];
    const result = resolvedAlignmentForTrack(taus, alignment);
    expect(result.map(w => w.word)).toEqual(["hello", "um", "world", "foo"]);
  });

  it("excludes words in gaps between taus", () => {
    // Gap at 0.5-1.0 (where "um" lives at 0.6-0.8)
    const taus = [
      audioTau("hello", 0, 0.5),
      spacerTau(0.5),
      audioTau("world foo", 1.0, 1.5),
    ];
    const result = resolvedAlignmentForTrack(taus, alignment);
    expect(result.map(w => w.word)).toEqual(["hello", "world", "foo"]);
  });

  it("handles multiple gaps", () => {
    const taus = [
      audioTau("hello", 0, 0.5),
      spacerTau(0.5),
      audioTau("world", 1.0, 0.5),
      spacerTau(0.5),
      audioTau("foo", 2.0, 0.5),
    ];
    const result = resolvedAlignmentForTrack(taus, alignment);
    expect(result.map(w => w.word)).toEqual(["hello", "world", "foo"]);
  });

  it("returns empty when no audio taus", () => {
    const taus = [spacerTau(3)];
    expect(resolvedAlignmentForTrack(taus, alignment)).toEqual([]);
  });

  it("returns empty for empty taus", () => {
    expect(resolvedAlignmentForTrack([], alignment)).toEqual([]);
  });

  it("handles single tau covering partial range", () => {
    const taus = [audioTau("hello um", 0, 0.9)];
    const result = resolvedAlignmentForTrack(taus, alignment);
    expect(result.map(w => w.word)).toEqual(["hello", "um"]);
  });
});

// ─── resolvedAlignmentForSequence ───────────────────────────────────────────

describe("resolvedAlignmentForSequence", () => {
  it("merges resolved alignments from multiple tracks", () => {
    const trackA = {
      taus: [audioTau("hello", 0, 0.5), spacerTau(0.5), audioTau("world", 1.0, 0.5)],
      alignment: [word("hello", 0, 0.5), word("um", 0.6, 0.8), word("world", 1.0, 1.5)],
    };
    const trackB = {
      taus: [audioTau("yes", 0.55, 0.35)],
      alignment: [word("yes", 0.55, 0.9)],
    };

    const combined = [
      word("hello", 0, 0.5),
      word("yes", 0.55, 0.9),
      word("um", 0.6, 0.8),
      word("world", 1.0, 1.5),
    ];

    const result = resolvedAlignmentForSequence([trackA, trackB], combined);
    // "um" is excluded (in trackA's gap, not covered by trackB), "yes" is included
    expect(result.map(w => w.word)).toEqual(["hello", "yes", "world"]);
  });

  it("handles single track", () => {
    const track = {
      taus: [audioTau("hello world", 0, 2)],
      alignment: [word("hello", 0, 0.5), word("world", 1.0, 1.5)],
    };
    const combined = [word("hello", 0, 0.5), word("world", 1.0, 1.5)];
    const result = resolvedAlignmentForSequence([track], combined);
    expect(result.map(w => w.word)).toEqual(["hello", "world"]);
  });

  it("returns full combined when no tracks have gaps", () => {
    const track = {
      taus: [audioTau("all words", 0, 3)],
      alignment: [word("all", 0, 0.5), word("words", 1, 1.5)],
    };
    const combined = [word("all", 0, 0.5), word("words", 1, 1.5)];
    const result = resolvedAlignmentForSequence([track], combined);
    expect(result).toEqual(combined);
  });
});

// ─── activeWordsInRange ─────────────────────────────────────────────────────

describe("activeWordsInRange", () => {
  const alignment = [
    word("hello", 0, 0.5),
    word("world", 1.0, 1.5),
    word("foo", 2.0, 2.5),
  ];

  it("returns words fully within range", () => {
    const result = activeWordsInRange(alignment, 0, 3);
    expect(result.map(w => w.word)).toEqual(["hello", "world", "foo"]);
  });

  it("excludes words outside range", () => {
    const result = activeWordsInRange(alignment, 0, 1.5);
    expect(result.map(w => w.word)).toEqual(["hello", "world"]);
  });

  it("returns empty when no words in range", () => {
    expect(activeWordsInRange(alignment, 5, 10)).toEqual([]);
  });

  it("returns empty for empty alignment", () => {
    expect(activeWordsInRange([], 0, 10)).toEqual([]);
  });
});

// ─── subtractTauTextByAlignment ─────────────────────────────────────────────────────────

describe("subtractTauTextByAlignment", () => {
  // Resolved alignment — "um" has been removed
  const resolved = [
    word("hello", 0, 0.5),
    word("world", 1.0, 1.5),
  ];

  const compWords: FormattedWord[] = [
    fw("hello", "Hello,", 0, 0.5),
    fw("um", "um,", 0.6, 0.8),
    fw("world", "world!", 1.0, 1.5, "\n"),
  ];

  it("removes words not in resolved alignment via set intersection", () => {
    const tau = audioTau("Hello, um, world!\n", 0, 2);
    const result = subtractTauTextByAlignment(tau, resolved, compWords);
    expect(result.text.string).toContain("Hello,");
    expect(result.text.string).toContain("world!");
    expect(result.text.string).not.toMatch(/\bum\b/);
  });

  it("preserves formatting from compositionFormattedWords", () => {
    // All words active — should render from formattedWords
    const allResolved = [
      word("hello", 0, 0.5),
      word("um", 0.6, 0.8),
      word("world", 1.0, 1.5),
    ];
    const tau = audioTau("Hello, um, world!\n", 0, 2);
    const result = subtractTauTextByAlignment(tau, allResolved, compWords);
    expect(result.text.string).toContain("Hello,");
    expect(result.text.string).toContain("um,");
    expect(result.text.string).toContain("world!");
  });

  it("handles multiple removed words", () => {
    const moreWords: FormattedWord[] = [
      fw("hello", "Hello,", 0, 0.5),
      fw("um", "um,", 0.6, 0.8),
      fw("uh", "uh,", 0.85, 0.95),
      fw("world", "world!", 1.0, 1.5, "\n"),
    ];
    const tau = audioTau("Hello, um, uh, world!\n", 0, 2);
    const result = subtractTauTextByAlignment(tau, resolved, moreWords);
    expect(result.text.string).toContain("Hello,");
    expect(result.text.string).toContain("world!");
    expect(result.text.string).not.toMatch(/\bum\b/);
    expect(result.text.string).not.toMatch(/\buh\b/);
  });

  it("skips spacer taus (no mediaRefId)", () => {
    const tau = spacerTau(0.5);
    expect(subtractTauTextByAlignment(tau, resolved, [])).toBe(tau);
  });

  it("skips script clips", () => {
    const tau = makeTau({ text: "narration", duration: 1, isScriptClip: true });
    expect(subtractTauTextByAlignment(tau, resolved, [])).toBe(tau);
  });

  it("skips blocked taus", () => {
    const tau = audioTau("hello\n", 0, 0.5);
    tau.isBlocked = true;
    expect(subtractTauTextByAlignment(tau, resolved, [])).toBe(tau);
  });

  it("produces newline-only text when no resolved words in range", () => {
    const tau = audioTau("whatever\n", 5, 1);
    expect(subtractTauTextByAlignment(tau, resolved, []).text.string).toBe("\n");
  });

  it("returns newline when all surviving words are removed", () => {
    const tau = audioTau("Hello, world!\n", 5, 1);
    const result = subtractTauTextByAlignment(tau, [], compWords);
    expect(result.text.string).toBe("\n");
  });

  it("falls back to text-walk when formattedWords is empty", () => {
    const tau = audioTau("Hello, um, world!\n", 0, 2);
    const result = subtractTauTextByAlignment(tau, resolved, []);
    // No formattedWords — walks text against alignment, preserving formatting
    expect(result.text.string).toContain("Hello,");
    expect(result.text.string).toContain("world!");
    expect(result.text.string).not.toMatch(/\bum\b/);
  });

  it("preserves tau id and audioSegment", () => {
    const tau = audioTau("Hello, um, world!\n", 0, 2);
    const result = subtractTauTextByAlignment(tau, resolved, compWords);
    expect(result.id).toBe(tau.id);
    expect(result.audioSegment).toEqual(tau.audioSegment);
  });
});

// ─── refreshComposition (with compositionFormattedWords) ────────────────────

describe("refreshComposition — with compositionFormattedWords", () => {
  it("passes compositionFormattedWords through to subtractTauTextByAlignment", () => {
    const resolved = [
      word("hello", 0, 0.5),
      word("world", 1.0, 1.5),
    ];
    const compWords: FormattedWord[] = [
      fw("hello", "Hello,", 0, 0.5),
      fw("um", "um,", 0.6, 0.8),
      fw("world", "world!", 1.0, 1.5, "\n"),
    ];
    const comp = makeComposition([
      audioTau("Hello, um, world!\n", 0, 2),
    ]);

    const result = refreshComposition(comp, resolved, asSeqWords(compWords));
    const text = result.timeline.superTau.taus[0].text.string;
    // Preferred path should use formattedWords rendering
    expect(text).toContain("Hello,");
    expect(text).toContain("world!");
    expect(text).not.toMatch(/\bum\b/);
  });
});

// ─── refreshComposition ─────────────────────────────────────────────────────

describe("refreshComposition", () => {
  it("refreshes all taus preserving formatting", () => {
    const resolved = [
      word("hello", 0, 0.5),
      word("world", 1.0, 1.5),
      word("great", 2.5, 3.0),
    ];
    const seqWords: FormattedWord[] = [
      fw("hello", "Hello,", 0, 0.5),
      fw("um", "um,", 0.6, 0.8),
      fw("world", "world!", 1.0, 1.5, "\n"),
      fw("great", "Great.", 2.5, 3.0, "\n"),
    ];
    const comp = makeComposition([
      audioTau("Hello, um, world!\n", 0, 2),
      audioTau("Great.\n", 2, 1),
    ]);

    const result = refreshComposition(comp, resolved, asSeqWords(seqWords));
    const texts = result.timeline.superTau.taus.map(t => t.text.string);
    expect(texts[0]).toContain("Hello,");
    expect(texts[0]).toContain("world!");
    expect(texts[0]).not.toMatch(/\bum\b/);
    expect(texts[1]).toContain("Great.");
  });

  it("preserves composition metadata", () => {
    const resolved = [word("hello", 0, 0.5)];
    const seqWords: FormattedWord[] = [
      fw("hello", "Hello.", 0, 0.5),
    ];
    const comp = makeComposition([audioTau("Hello.\n", 0, 1)]);
    comp.name = "my comp";
    const result = refreshComposition(comp, resolved, asSeqWords(seqWords));
    expect(result.name).toBe("my comp");
  });
});
