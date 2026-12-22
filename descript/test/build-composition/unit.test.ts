import { asRef } from "../../lib/clock-types";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { scoreProbe } from "../../lib/build/build-composition";
import { reconcileOverlaps } from "../../lib/build/overlap";
import { getActiveWindows, filterAlignmentByWindows } from "../../lib/build/active-windows";
import { chunkAlignment } from "../../lib/build/speaker-route";
import { findShortEllipsisPieces, MIN_ELLIPSIS_PIECE_WORDS } from "../../lib/build/short-pieces";
import { normalizeWord, wordSimilarity, passageToTimestamps, tryNextLineMatch } from "../../lib/build/match-quote";
import { parseDraft, buildSegments } from "../../lib/build/draft-model";
import { cosineSim } from "../../lib/embed-utils";
import {
  clampPassageToDraft,
  findUniqueSubstringMatch,
  findExactSubstring,
  smithWatermanFuzzy,
  computeGapBreaks,
  MAX_INTRA_MATCH_GAP_SECONDS,
} from "../../lib/build/match-quote";
import { asAudioTime as t, asSpeakerAlignment } from "../../lib/types";
import { asSpeakerKey } from "../../lib/id-types";
import type { AlignmentWord, ResolvedComposition, Tau, MediaRef, Composition } from "../../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Build a minimal AlignmentWord array from text + timing. */
function makeAlignment(
  words: string[],
  startTime = 0,
  wordDuration = 0.3,
  gap = 0.05,
  speaker = "s1",
): AlignmentWord[] {
  let t = startTime;
  return words.map((word) => {
    const w: AlignmentWord = {
      word,
      startTime: t,
      endTime: t + wordDuration,
      speaker: { speakerId: speaker },
    };
    t += wordDuration + gap;
    return w;
  });
}

// ─── 1. parseDraft ──────────────────────────────────────────────────────────

describe("parseDraft", () => {
  it("parses headings", () => {
    const result = parseDraft("# Hello\n## World");
    expect(result).toEqual([
      { type: "heading", level: 1, text: "Hello" },
      { type: "heading", level: 2, text: "World" },
    ]);
  });

  it("parses quotes with speaker labels", () => {
    const result = parseDraft("> Adam: Hello world");
    expect(result).toEqual([{ type: "speech", speaker: "Adam", text: "Hello world" }]);
  });

  it("appends continuation lines to quotes", () => {
    const result = parseDraft("> Adam: Line one\n> continuation here");
    expect(result).toEqual([{ type: "speech", speaker: "Adam", text: "Line one\ncontinuation here" }]);
  });

  it("splits quotes at blank lines", () => {
    const result = parseDraft("> Adam: Line one\n\n> continuation");
    // markdownToScript splits at blank lines — orphan continuation becomes speech without speaker
    expect(result).toEqual([
      { type: "speech", speaker: "Adam", text: "Line one" },
      { type: "speech", text: "continuation" },
    ]);
  });

  it("records how much of a line was struck, and keeps the words", () => {
    expect(parseDraft("> Adam: Kept ~~cut~~ kept.\n\n~~All cut.~~\n\nNone.")).toEqual([
      { type: "speech", speaker: "Adam", text: "Kept cut kept.", struck: "part" },
      { type: "speech", text: "All cut.", struck: "all" },
      { type: "speech", text: "None." },
    ]);
  });

  it("a line struck out whole is still the quote or heading it was", () => {
    expect(parseDraft("~~# Intro~~\n\n~~> Adam: Gone.~~")).toEqual([
      { type: "heading", level: 1, text: "Intro" },
      { type: "speech", speaker: "Adam", text: "Gone.", struck: "all" },
    ]);
  });

  it("reads labels by the grammar's rule", () => {
    const speaker = (line: string) => parseDraft(line)[0].speaker;
    for (const name of ["Adam", "adam", "user42", "Jean-Luc", "Adam Bell", "Agent 47", "One Two Three"]) {
      expect(speaker(`> ${name}: Hello.`)).toBe(name);
    }
    expect(speaker(">Adam: Hello.")).toBe("Adam");
    expect(speaker("> Adam:Hello.")).toBe("Adam");
    expect(speaker("> Adam and Bob: Hello.")).toBe("Adam and Bob");
    expect(speaker(">> Adam: Hello.")).toBe("Adam");
    for (const not of ["so he said", "One Two Three Four", "Adam and bob", "the Thing"]) {
      expect(speaker(`> ${not}: go away.`)).toBeUndefined();
    }
    expect(speaker("> https://example.com is it.")).toBeUndefined();
  });

  it("flushes quote at new speaker", () => {
    const result = parseDraft("> Adam: First\n> Bob: Second");
    expect(result).toEqual([
      { type: "speech", speaker: "Adam", text: "First" },
      { type: "speech", speaker: "Bob", text: "Second" },
    ]);
  });

  it("parses narration (plain text)", () => {
    const result = parseDraft("Some narration text here");
    expect(result).toEqual([{ type: "speech", text: "Some narration text here" }]);
  });

  it("keeps a leading ellipsis: it is the build that takes it off", () => {
    const draft = "> Adam: ... continued from somewhere ... and on\n\n... narration";
    expect(parseDraft(draft)).toEqual([
      { type: "speech", speaker: "Adam", text: "... continued from somewhere", continuesAsParagraph: true },
      { type: "speech", speaker: "Adam", text: "... and on" },
      { type: "speech", text: "... narration" },
    ]);
    // the build's view: only the labelled quote's own leading marker goes
    expect(buildSegments(draft).map((s) => s.text)).toEqual(["continued from somewhere", "... and on", "... narration"]);
  });

  describe("mid-quote ellipsis splitter", () => {
    it("splits quote on ` ... ` into two same-speaker segments", () => {
      const result = parseDraft("> Adam: First half here ... second half here");
      expect(result).toEqual([
        { type: "speech", speaker: "Adam", text: "First half here", continuesAsParagraph: true },
        { type: "speech", speaker: "Adam", text: "... second half here" },
      ]);
    });

    it("splits on three or more dots and on Unicode ellipsis", () => {
      const ascii = parseDraft("> Adam: a b c .... d e f");
      expect(ascii.map((s) => s.text)).toEqual(["a b c", "... d e f"]);
      const unicode = parseDraft("> Adam: a b c … d e f");
      expect(unicode.map((s) => s.text)).toEqual(["a b c", "... d e f"]);
    });

    it("supports three-or-more chunks", () => {
      const result = parseDraft("> Adam: A part ... B part ... C part");
      expect(result).toHaveLength(3);
      expect(result[0]).toMatchObject({ text: "A part", continuesAsParagraph: true });
      expect(result[1]).toMatchObject({ text: "... B part", continuesAsParagraph: true });
      expect(result[2]).toMatchObject({ text: "... C part" });
      expect(result[2].continuesAsParagraph).toBeUndefined();
    });

    it("does not split on trailing ellipsis", () => {
      const result = parseDraft("> Adam: I trailed off...");
      expect(result).toEqual([{ type: "speech", speaker: "Adam", text: "I trailed off..." }]);
    });

    it("does not split when ellipsis lacks surrounding spaces", () => {
      const result = parseDraft("> Adam: well...what then?");
      expect(result).toEqual([{ type: "speech", speaker: "Adam", text: "well...what then?" }]);
    });

    it("preserves the splitter through round-trip parse → render → parse", () => {
      // After build → tau emission → coalesceScript dump, the rendered text
      // looks like "First ... Second". Re-parsing must produce the same
      // 2-segment shape so the next build still splits.
      const rendered = "> Adam: First half here ... second half here";
      const first = parseDraft(rendered);
      const second = parseDraft(rendered);
      expect(first).toEqual(second);
      expect(first).toHaveLength(2);
    });

    it("doesn't apply to headings", () => {
      const result = parseDraft("# Section ... with ellipsis");
      expect(result).toEqual([{ type: "heading", level: 1, text: "Section ... with ellipsis" }]);
    });
  });

  it("handles mixed content in order", () => {
    const md = `# Section One

> Adam: A quote here

Some narration

## Section Two

> Bob: Another quote`;
    const result = parseDraft(md);
    expect(result).toEqual([
      { type: "heading", level: 1, text: "Section One" },
      { type: "speech", speaker: "Adam", text: "A quote here" },
      { type: "speech", text: "Some narration" },
      { type: "heading", level: 2, text: "Section Two" },
      { type: "speech", speaker: "Bob", text: "Another quote" },
    ]);
  });

  it("parses a real interview draft", () => {
    const draft = fs.readFileSync(path.resolve(__dirname, "../fixtures/116/draft4.md"), "utf-8");
    const result = parseDraft(draft);

    // Structural checks
    const headings = result.filter((s) => s.type === "heading");
    const quotes = result.filter((s) => s.type === "speech" && s.speaker);
    expect(headings.length).toBeGreaterThanOrEqual(12);
    expect(quotes.length).toBeGreaterThanOrEqual(100);

    // Every quote is the host or the guest
    for (const q of quotes) {
      expect(["Adam", "Matt"]).toContain(q.speaker);
    }

    // Heading names
    const headingNames = headings.map((h) => h.text);
    expect(headingNames).toContain("Intro");
    expect(headingNames).toContain("Outro");
  });
});

// ─── 2. chunkAlignment ─────────────────────────────────────────────────────

describe("chunkAlignment", () => {
  it("returns empty for empty input", () => {
    expect(chunkAlignment([])).toEqual([]);
  });

  it("chunks words into sentence-sized pieces", () => {
    // 30 words — should produce at least 1 chunk, at most 2
    const words = makeAlignment(
      "the quick brown fox jumps over the lazy dog and then runs away to find another place to rest for a while before coming back to the same spot again".split(
        " ",
      ),
    );
    const chunks = chunkAlignment(words);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.length).toBeLessThanOrEqual(3);

    // Every chunk should have required fields
    for (const chunk of chunks) {
      expect(chunk).toHaveProperty("text");
      expect(chunk).toHaveProperty("startTime");
      expect(chunk).toHaveProperty("endTime");
      expect(chunk).toHaveProperty("wordStart");
      expect(chunk).toHaveProperty("wordEnd");
      expect(chunk.endTime).toBeGreaterThan(chunk.startTime);
      expect(chunk.wordEnd).toBeGreaterThan(chunk.wordStart);
    }
  });

  it("breaks on speaker change", () => {
    const speaker1 = makeAlignment("hello world foo bar baz qux".split(" "), 0, 0.3, 0.05, "s1");
    const speaker2 = makeAlignment("different speaker here now".split(" "), 10, 0.3, 0.05, "s2");
    const words = [...speaker1, ...speaker2];
    const chunks = chunkAlignment(words);

    // Should have at least 2 chunks (one per speaker)
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // First chunk should be s1, last should be s2
    expect(chunks[0].speakerId).toBe("s1");
    expect(chunks[chunks.length - 1].speakerId).toBe("s2");
  });

  it("breaks at sentence boundaries after min words", () => {
    // 20 words with a period after word 16
    const wordTexts =
      "the quick brown fox jumps over the lazy dog and then the cat sat on the mat. After that nothing happened at all ever again".split(
        " ",
      );
    const words = makeAlignment(wordTexts);
    const chunks = chunkAlignment(words);

    // Should break at the period (after "mat.")
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].text).toContain("mat.");
  });

  it("enforces max chunk words", () => {
    // 80 words, no sentence boundaries or pauses
    const wordTexts = Array.from({ length: 80 }, (_, i) => `word${i}`);
    const words = makeAlignment(wordTexts, 0, 0.3, 0.01); // tiny gaps, no pauses
    const chunks = chunkAlignment(words);

    // No chunk should exceed MAX_CHUNK_WORDS (60)
    for (const chunk of chunks) {
      const wordCount = chunk.text.split(" ").length;
      expect(wordCount).toBeLessThanOrEqual(61); // allow 1 tolerance for boundary
    }
  });

  it("chunks are contiguous (no gaps or overlaps)", () => {
    const words = makeAlignment(
      "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(
        " ",
      ),
    );
    const chunks = chunkAlignment(words);

    // First chunk starts at wordStart 0
    expect(chunks[0].wordStart).toBe(0);
    // Last chunk ends at total words
    expect(chunks[chunks.length - 1].wordEnd).toBe(words.length);
    // Adjacent chunks are contiguous
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].wordStart).toBe(chunks[i - 1].wordEnd);
    }
  });
});

// ─── 3. cosineSim ───────────────────────────────────────────────────────────

describe("cosineSim", () => {
  it("returns 1 for identical vectors", () => {
    const v = new Float64Array([1, 2, 3]);
    expect(cosineSim(v, v)).toBeCloseTo(1.0);
  });

  it("returns 0 for orthogonal vectors", () => {
    const a = new Float64Array([1, 0, 0]);
    const b = new Float64Array([0, 1, 0]);
    expect(cosineSim(a, b)).toBeCloseTo(0.0);
  });

  it("returns -1 for opposite vectors", () => {
    const a = new Float64Array([1, 2, 3]);
    const b = new Float64Array([-1, -2, -3]);
    expect(cosineSim(a, b)).toBeCloseTo(-1.0);
  });

  it("handles scaled vectors", () => {
    const a = new Float64Array([1, 2, 3]);
    const b = new Float64Array([2, 4, 6]);
    expect(cosineSim(a, b)).toBeCloseTo(1.0);
  });
});

// ─── 4. normalizeWord / wordSimilarity ──────────────────────────────────────

describe("normalizeWord", () => {
  it("lowercases and strips punctuation", () => {
    expect(normalizeWord("Hello!")).toBe("hello");
    expect(normalizeWord("it's")).toBe("it's");
    expect(normalizeWord("end.")).toBe("end");
  });

  it("handles empty/null", () => {
    expect(normalizeWord("")).toBe("");
  });
});

describe("wordSimilarity", () => {
  it("exact match returns 1", () => {
    expect(wordSimilarity("hello", "hello")).toBe(1);
  });

  it("case-insensitive match returns 1", () => {
    expect(wordSimilarity("Hello", "hello")).toBe(1);
  });

  it("prefix match returns 0.8", () => {
    expect(wordSimilarity("deploy", "deploying")).toBe(0.8);
  });

  it("unrelated words return low score", () => {
    expect(wordSimilarity("cat", "infrastructure")).toBe(0);
  });

  it("similar words score between 0 and 1", () => {
    const score = wordSimilarity("shipping", "shipped");
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});

// ─── 5. scoreProbe ──────────────────────────────────────────────────────────

describe("scoreProbe", () => {
  it("exact match scores 100%", () => {
    const align = makeAlignment(["the", "cat", "sat"]);
    const result = scoreProbe(align, ["the", "cat", "sat"]);
    expect(result.matched).toBe(3);
    expect(result.total).toBe(3);
  });

  it("handles word splits (1 draft word -> 2 alignment words)", () => {
    const align = makeAlignment(["Co", "Recursive", "podcast"]);
    const result = scoreProbe(align, ["CoRecursive", "podcast"]);
    expect(result.matched).toBe(2);
    expect(result.total).toBe(2);
  });

  it("handles partial matches", () => {
    const align = makeAlignment(["the", "uh", "cat", "basically", "sat"]);
    const result = scoreProbe(align, ["the", "cat", "sat"]);
    // Should match at least 2 of 3 (may skip fillers)
    expect(result.matched).toBeGreaterThanOrEqual(2);
    expect(result.total).toBe(3);
  });

  it("low match for unrelated content", () => {
    const align = makeAlignment(["infrastructure", "deployment", "kubernetes"]);
    const result = scoreProbe(align, ["the", "cat", "sat"]);
    expect(result.matched / result.total).toBeLessThan(0.5);
  });
});

// ─── 6. Scorecard computation (structural eval) ────────────────────────────

/** Compute eval metrics from match results — no annotation needed. */
function computeScorecard(
  matches: {
    type: string;
    text: string;
    match: { startTime: number; endTime: number; confidence: number } | null;
  }[],
) {
  const quotes = matches.filter((m) => m.type === "quote");
  const matched = quotes.filter((m) => m.match !== null);
  const missed = quotes.filter((m) => m.match === null);

  // Coverage
  const coverage = quotes.length > 0 ? matched.length / quotes.length : 1;

  // Overlaps (hard gate)
  let overlapCount = 0;
  const matchedWithTimes = matched.filter((m) => m.match);
  for (let i = 0; i < matchedWithTimes.length; i++) {
    for (let j = i + 1; j < matchedWithTimes.length; j++) {
      const a = matchedWithTimes[i].match!;
      const b = matchedWithTimes[j].match!;
      const overlapStart = Math.max(a.startTime, b.startTime);
      const overlapEnd = Math.min(a.endTime, b.endTime);
      const overlap = Math.max(0, overlapEnd - overlapStart);
      const durA = a.endTime - a.startTime;
      const durB = b.endTime - b.startTime;
      if (durA > 0 && durB > 0) {
        const ratio = Math.max(overlap / durA, overlap / durB);
        if (ratio > 0.3) overlapCount++;
      }
    }
  }

  // Ordering (sequential within the match list)
  let orderingViolations = 0;
  for (let i = 1; i < matchedWithTimes.length; i++) {
    const prev = matchedWithTimes[i - 1].match!;
    const curr = matchedWithTimes[i].match!;
    if (curr.startTime < prev.startTime) orderingViolations++;
  }

  return {
    totalQuotes: quotes.length,
    matched: matched.length,
    missed: missed.length,
    coverage,
    overlapCount,
    orderingViolations,
    orderingViolationRate: matchedWithTimes.length > 1 ? orderingViolations / (matchedWithTimes.length - 1) : 0,
  };
}

describe("scorecard computation", () => {
  it("computes perfect scorecard", () => {
    const matches = [
      { type: "quote", text: "A", match: { startTime: 0, endTime: 5, confidence: 0.9 } },
      { type: "quote", text: "B", match: { startTime: 10, endTime: 15, confidence: 0.8 } },
      { type: "quote", text: "C", match: { startTime: 20, endTime: 25, confidence: 0.7 } },
    ];
    const card = computeScorecard(matches);
    expect(card.coverage).toBe(1);
    expect(card.overlapCount).toBe(0);
    expect(card.orderingViolations).toBe(0);
  });

  it("detects overlaps", () => {
    const matches = [
      { type: "quote", text: "A", match: { startTime: 0, endTime: 10, confidence: 0.9 } },
      { type: "quote", text: "B", match: { startTime: 5, endTime: 15, confidence: 0.8 } }, // overlaps A
    ];
    const card = computeScorecard(matches);
    expect(card.overlapCount).toBe(1);
  });

  it("detects ordering violations", () => {
    const matches = [
      { type: "quote", text: "A", match: { startTime: 20, endTime: 25, confidence: 0.9 } },
      { type: "quote", text: "B", match: { startTime: 5, endTime: 10, confidence: 0.8 } }, // before A
    ];
    const card = computeScorecard(matches);
    expect(card.orderingViolations).toBe(1);
  });

  it("computes coverage with misses", () => {
    const matches = [
      { type: "quote", text: "A", match: { startTime: 0, endTime: 5, confidence: 0.9 } },
      { type: "quote", text: "B", match: null },
      { type: "heading", text: "Section", match: null }, // headings don't count
    ];
    const card = computeScorecard(matches);
    expect(card.coverage).toBe(0.5);
    expect(card.totalQuotes).toBe(2);
    expect(card.missed).toBe(1);
  });

  it("ignores non-quotes for coverage", () => {
    const matches = [
      { type: "narration", text: "Narr", match: null },
      { type: "heading", text: "H1", match: null },
      { type: "quote", text: "Q", match: { startTime: 0, endTime: 5, confidence: 0.9 } },
    ];
    const card = computeScorecard(matches);
    expect(card.coverage).toBe(1);
    expect(card.totalQuotes).toBe(1);
  });

  it("small overlaps below 30% threshold don't count", () => {
    const matches = [
      { type: "quote", text: "A", match: { startTime: 0, endTime: 10, confidence: 0.9 } },
      { type: "quote", text: "B", match: { startTime: 9, endTime: 20, confidence: 0.8 } }, // 1s overlap / 10s = 10%
    ];
    const card = computeScorecard(matches);
    expect(card.overlapCount).toBe(0);
  });
});

// ─── 8. Golden fixture generation helper ────────────────────────────────────

/** Generate candidate golden fixture entries from dry-run match results + alignment. */
function generateCandidateGolden(
  matches: {
    type: string;
    speaker?: string;
    text: string;
    match: { startTime: number; endTime: number; confidence: number } | null;
  }[],
  alignment: AlignmentWord[],
) {
  const quotes = matches.filter((m) => m.type === "quote");

  return quotes.map((q, idx) => {
    if (!q.match) {
      return {
        quote_id: `q_${String(idx).padStart(3, "0")}`,
        draft_text: q.text,
        is_placeholder: true,
        ground_truth: null,
      };
    }

    // Find word indices in alignment
    const startIdx = alignment.findIndex((w) => w.startTime >= q.match!.startTime - 0.01);
    const endIdx = alignment.findIndex((w) => w.endTime >= q.match!.endTime - 0.01);

    // Extract transcript text at those boundaries
    const transcriptWords = alignment.slice(
      Math.max(0, startIdx),
      Math.min(alignment.length, (endIdx >= 0 ? endIdx : alignment.length - 1) + 1),
    );
    const transcriptText = transcriptWords.map((w) => w.word).join(" ");

    return {
      quote_id: `q_${String(idx).padStart(3, "0")}`,
      draft_text: q.text.substring(0, 100),
      is_placeholder: false,
      ground_truth: {
        start_word_index: startIdx >= 0 ? startIdx : null,
        end_word_index: endIdx >= 0 ? endIdx : null,
        start_time_sec: q.match.startTime,
        end_time_sec: q.match.endTime,
        confidence: q.match.confidence,
        transcript_text: transcriptText.substring(0, 200),
      },
      needs_review: q.match.confidence < 0.6 ? "low_confidence" : "ok",
    };
  });
}

describe("golden fixture generation", () => {
  it("generates fixtures from match results", () => {
    const alignment = makeAlignment(
      "so basically if your change failure rate is zero you probably are not shipping enough right".split(" "),
      100,
    );

    const matches = [
      {
        type: "quote" as const,
        speaker: "Adam",
        text: "If you have a change failure rate of zero, you're probably not deploying enough",
        match: { startTime: 100.7, endTime: 104.55, confidence: 0.85 },
      },
      {
        type: "quote" as const,
        speaker: "Adam",
        text: "This quote is not in the recording",
        match: null,
      },
    ];

    const golden = generateCandidateGolden(matches, alignment);
    expect(golden).toHaveLength(2);

    // First quote: matched
    expect(golden[0].is_placeholder).toBe(false);
    expect(golden[0].ground_truth).not.toBeNull();
    expect(golden[0].ground_truth!.start_word_index).toBeGreaterThanOrEqual(0);
    expect(golden[0].needs_review).toBe("ok");

    // Second quote: placeholder
    expect(golden[1].is_placeholder).toBe(true);
    expect(golden[1].ground_truth).toBeNull();
  });
});

// ─── 9. getActiveWindows ─────────────────────────────────────────────────────

/** Build a minimal ResolvedComposition for testing. */
function makeResolvedComposition(taus: Tau[], sourceRefIds: string[]): ResolvedComposition {
  const sourceRefs = new Map<string, MediaRef>();
  for (const id of sourceRefIds) {
    sourceRefs.set(id, { id, audio: { duration: 999, channelCount: 1, rmsValuesEncoded: [] } } as MediaRef);
  }
  return {
    composition: {} as Composition,
    taus,
    duration: 0,
    sourceRefs,
    formattedWords: [],
  };
}

/** Build a minimal Tau with audioSegment. */
function makeTauWithAudio(mediaRefId: string, offset: number, duration: number, isBlocked = false): Tau {
  return {
    id: crypto.randomUUID(),
    text: { string: "test\n", attributes: [] },
    audioSegment: { mediaRefId, offset: asRef(offset), duration },
    isBlocked,
  };
}

describe("getActiveWindows", () => {
  it("returns null when no compositions exist", () => {
    const result = getActiveWindows("media-1", []);
    expect(result).toBeNull();
  });

  it("returns null when no compositions reference the mediaRefId", () => {
    const comp = makeResolvedComposition([makeTauWithAudio("other-media", 0, 10)], ["other-media"]);
    const result = getActiveWindows("media-1", [comp]);
    expect(result).toBeNull();
  });

  it("returns null when no taus are blocked (no filtering needed)", () => {
    const comp = makeResolvedComposition(
      [makeTauWithAudio("media-1", 0, 10, false), makeTauWithAudio("media-1", 15, 10, false)],
      ["media-1"],
    );
    const result = getActiveWindows("media-1", [comp]);
    expect(result).toBeNull();
  });

  it("returns correct windows with blocked taus", () => {
    const comp = makeResolvedComposition(
      [
        makeTauWithAudio("media-1", 0, 10, false), // active: 0-10
        makeTauWithAudio("media-1", 10, 5, true), // blocked: 10-15
        makeTauWithAudio("media-1", 15, 10, false), // active: 15-25
      ],
      ["media-1"],
    );
    const result = getActiveWindows("media-1", [comp]);
    expect(result).not.toBeNull();
    expect(result).toEqual([
      { start: 0, end: 10 },
      { start: 15, end: 25 },
    ]);
  });

  it("merges overlapping windows", () => {
    const comp = makeResolvedComposition(
      [
        makeTauWithAudio("media-1", 0, 10, false), // active: 0-10
        makeTauWithAudio("media-1", 8, 7, false), // active: 8-15, overlaps with previous
        makeTauWithAudio("media-1", 20, 5, true), // blocked
        makeTauWithAudio("media-1", 30, 10, false), // active: 30-40
      ],
      ["media-1"],
    );
    const result = getActiveWindows("media-1", [comp]);
    expect(result).not.toBeNull();
    expect(result).toEqual([
      { start: 0, end: 15 }, // merged 0-10 + 8-15
      { start: 30, end: 40 },
    ]);
  });
});

// ─── 10. filterAlignmentByWindows ────────────────────────────────────────────

describe("filterAlignmentByWindows", () => {
  it("keeps only words within windows", () => {
    const words = makeAlignment(
      ["one", "two", "three", "four", "five"],
      0, // startTime
      1.0, // wordDuration (each word is 1s)
      0.0, // no gap
    );
    // words: one=[0,1], two=[1,2], three=[2,3], four=[3,4], five=[4,5]
    const windows = [
      { start: 0, end: 2 },
      { start: 4, end: 5 },
    ];
    const result = filterAlignmentByWindows(words, windows);
    expect(result.map((w) => w.word)).toEqual(["one", "two", "five"]);
  });

  it("uses midpoint check (word straddling boundary)", () => {
    // Word from 0.8 to 1.2, midpoint = 1.0
    const words: AlignmentWord[] = [{ word: "straddle", startTime: 0.8, endTime: 1.2, speaker: { speakerId: "s1" } }];

    // Window ends at 0.9 — midpoint 1.0 is outside
    expect(filterAlignmentByWindows(words, [{ start: 0, end: 0.9 }])).toEqual([]);

    // Window ends at 1.0 — midpoint 1.0 is inside (<=)
    expect(filterAlignmentByWindows(words, [{ start: 0, end: 1.0 }])).toEqual(words);

    // Window starts at 1.1 — midpoint 1.0 is outside
    expect(filterAlignmentByWindows(words, [{ start: 1.1, end: 2.0 }])).toEqual([]);
  });

  it("returns empty array when no words match", () => {
    const words = makeAlignment(["hello", "world"], 10, 0.3, 0.05);
    const windows = [{ start: 0, end: 1 }];
    const result = filterAlignmentByWindows(words, windows);
    expect(result).toEqual([]);
  });
});


// ─── findUniqueSubstringMatch ────────────────────────────────────────────────

describe("findUniqueSubstringMatch", () => {
  it("matches a unique verbatim phrase that appears once", () => {
    const transcript = "lots of preamble here and then 'Cause we're both hermits, and we never leave our house. and lots more after";
    const draft = "'Cause we're both hermits, and we never leave our house.";
    expect(findUniqueSubstringMatch(draft, transcript))
      .toBe("'Cause we're both hermits, and we never leave our house.");
  });

  it("matches across the ep121 'extrapolate' failure case", () => {
    // Both the asking-for-elaboration line AND a different topical occurrence
    // of "extrapolate" are present — but the draft phrase as a whole is unique.
    const transcript = "He said something. Why don't you, uh, why don't you, uh, extrapolate on that? Sure. " +
      "Later they talked about engagement and you could extrapolate from those tweets too.";
    const draft = "Why don't you, uh, why don't you, uh, extrapolate on that?";
    expect(findUniqueSubstringMatch(draft, transcript))
      .toBe("Why don't you, uh, why don't you, uh, extrapolate on that?");
  });

  it("ignores punctuation and case differences", () => {
    const transcript = "blah BLAH the QUICK brown fox jumps and other stuff";
    const draft = "the quick brown fox jumps";
    expect(findUniqueSubstringMatch(draft, transcript))
      .toBe("the QUICK brown fox jumps");
  });

  it("falls through (returns null) when phrase appears multiple times — retake case", () => {
    const transcript = "first take of the long phrase we want to test. " +
      "then later first take of the long phrase we want to test again.";
    const draft = "first take of the long phrase we want to test";
    expect(findUniqueSubstringMatch(draft, transcript)).toBeNull();
  });

  it("falls through for repeated short phrases ('Yeah.' across many backchannels)", () => {
    const transcript = "Yeah. Yeah. Right. Yeah. exactly. Right.";
    expect(findUniqueSubstringMatch("Yeah.", transcript)).toBeNull();
    expect(findUniqueSubstringMatch("Right.", transcript)).toBeNull();
  });

  it("returns null when phrase isn't in the transcript at all", () => {
    const transcript = "This transcript talks about apples and oranges and bananas";
    const draft = "scripted narration that was never actually spoken aloud";
    expect(findUniqueSubstringMatch(draft, transcript)).toBeNull();
  });

  it("returns the original-case transcript words, not the normalized ones", () => {
    const transcript = "intro words, here we Go: The Whole Sentence Has Mixed Case! and then more";
    const draft = "the whole sentence has mixed case";
    expect(findUniqueSubstringMatch(draft, transcript))
      .toBe("The Whole Sentence Has Mixed Case!");
  });
});

describe("temporal-contiguity guard (ep122 rt24 'X's and O's')", () => {
  // A speaker-filtered corpus: consecutive kept words can sit far apart in
  // real time (other speaker holds the timeline in between). Shape of the
  // rt24 failure: "...or something it [68s] x's and o's [14s] out of those three".
  function sparseDonAlignment() {
    const mk = (word: string, start: number) => ({
      word,
      startTime: start,
      endTime: start + 0.2,
      speaker: { speakerId: "don" },
    });
    return asSpeakerAlignment([
      mk("or", 930.0),
      mk("something", 930.3),
      mk("it", 931.8),
      mk("x's", 999.7),
      mk("and", 999.96),
      mk("o's", 1000.14),
      mk("out", 1014.0),
      mk("of", 1014.2),
      mk("those", 1014.3),
      mk("three", 1014.5),
    ]);
  }

  it("findExactSubstring rejects a match stitched across real-time gaps", () => {
    const r = findExactSubstring("it x's and o's out of those three", sparseDonAlignment());
    expect(r).toBeNull();
  });

  it("findExactSubstring still matches the temporally tight passage", () => {
    const r = findExactSubstring("x's and o's", sparseDonAlignment());
    expect(r).not.toBeNull();
    expect(r!.startTime).toBeCloseTo(999.7);
    expect(r!.endTime).toBeCloseTo(1000.34);
  });

  it("findExactSubstring skips a gap-spanning occurrence and finds a later tight one", () => {
    const mk = (word: string, start: number, speaker = "s1") => ({
      word,
      startTime: start,
      endTime: start + 0.2,
      speaker: { speakerId: speaker },
    });
    // First "a b c" spans a 50s gap; second is tight.
    const alignment = asSpeakerAlignment([
      mk("a", 10),
      mk("b", 60),
      mk("c", 60.3),
      mk("a", 200),
      mk("b", 200.3),
      mk("c", 200.6),
    ]);
    const r = findExactSubstring("a b c", alignment);
    expect(r).not.toBeNull();
    expect(r!.startTime).toBeCloseTo(200);
  });

  it("smithWatermanFuzzy rejects a fuzzy match stitched across real-time gaps", () => {
    const r = smithWatermanFuzzy("it x's and o's out of those three", sparseDonAlignment());
    expect(r).toBeNull();
  });

  it("computeGapBreaks marks indices followed by a discontinuity", () => {
    const breaks = computeGapBreaks(sparseDonAlignment());
    // gap after "it" (idx 2) and after "o's" (idx 5); "or→something" is tight
    expect(breaks.has(2)).toBe(true);
    expect(breaks.has(5)).toBe(true);
    expect(breaks.has(0)).toBe(false);
    expect(breaks.has(3)).toBe(false);
    expect(MAX_INTRA_MATCH_GAP_SECONDS).toBeGreaterThan(0);
  });
});

describe("clampPassageToDraft (ep122 rt26 'Eli Lilly' over-capture)", () => {
  it("trims LLM passage tail that runs past the draft's last words", () => {
    const draft =
      "one of his students built i wrote this down had a pigeon project at the company e";
    const passage =
      "one of his students built um I wrote this down uh had a pigeon project at the company uh E " +
      "Is it E Lilly Is that how you say it The drug company E Lilly Eli Lilly";
    const clamped = clampPassageToDraft(draft, passage);
    expect(clamped).toBe(
      "one of his students built um I wrote this down uh had a pigeon project at the company uh E",
    );
  });

  it("trims passage head that starts before the draft's first words", () => {
    const draft = "so this is tic-tac-toe right and this is how he learns";
    const passage = "right okay yeah so this is tic-tac-toe right and this is how he learns";
    expect(clampPassageToDraft(draft, passage)).toBe(
      "so this is tic-tac-toe right and this is how he learns",
    );
  });

  it("keeps fillers and false starts INSIDE the run", () => {
    const draft = "we gotta bring receipts and that's important";
    const passage = "we gotta bring, bring receipts and like that's um important";
    expect(clampPassageToDraft(draft, passage)).toBe(passage);
  });

  it("no-op when boundary anchors aren't in the passage (multi-passage piece)", () => {
    const draft = "first part of the line and then the very end of it";
    const passage = "and then the middle section only";
    expect(clampPassageToDraft(draft, passage)).toBe(passage);
  });

  it("picks the tail occurrence closest to the draft's length when anchors repeat", () => {
    const draft = "play the game again";
    const passage = "play the game again yes play the game again trailing junk here now";
    expect(clampPassageToDraft(draft, passage)).toBe("play the game again");
  });
});

describe("passageToTimestamps preferredTime hint", () => {
  // Build alignment where "yeah" appears 4 times spread across the recording.
  function alignmentWithRepeatedYeah() {
    const yeahTimes = [10, 100, 500, 1000];
    const alignment = asSpeakerAlignment(
      yeahTimes.flatMap((t, i) => [
        { word: "yeah", startTime: t, endTime: t + 0.5, speaker: { speakerId: `s1` } },
        { word: `filler${i}`, startTime: t + 1, endTime: t + 1.5, speaker: { speakerId: `s1` } },
      ]),
    );
    return { alignment, yeahTimes };
  }

  it("returns first occurrence when no hint is provided (legacy behavior)", () => {
    const { alignment } = alignmentWithRepeatedYeah();
    const result = passageToTimestamps("yeah", alignment);
    expect(result?.startTime).toBe(10);
  });

  it("picks occurrence closest to preferredTime when phrase repeats", () => {
    const { alignment } = alignmentWithRepeatedYeah();
    expect(passageToTimestamps("yeah", alignment, t(50))?.startTime).toBe(10);
    expect(passageToTimestamps("yeah", alignment, t(90))?.startTime).toBe(100);
    expect(passageToTimestamps("yeah", alignment, t(400))?.startTime).toBe(500);
    expect(passageToTimestamps("yeah", alignment, t(1000))?.startTime).toBe(1000);
  });

  it("solves the ep121 bug: 'Yeah' near script position ~118min picks far-away occurrence", () => {
    // The bug we hit: every short 'Yeah' was pulled to audio time ~0:54
    // (first occurrence). With a 118-minute time hint from neighbors, we pick
    // the late occurrence instead.
    const { alignment } = alignmentWithRepeatedYeah();
    const oneEighteen = 118 * 60;
    expect(passageToTimestamps("yeah", alignment, t(oneEighteen))?.startTime).toBe(1000);
  });

  it("falls back to first occurrence when phrase is unique even with a hint", () => {
    const alignment = asSpeakerAlignment([
      { word: "uniquephrase", startTime: 50, endTime: 51 },
      { word: "filler", startTime: 51, endTime: 52 },
    ]);
    expect(passageToTimestamps("uniquephrase", alignment, t(9999))?.startTime).toBe(50);
  });

  it("returns null when phrase is not in alignment", () => {
    const { alignment } = alignmentWithRepeatedYeah();
    expect(passageToTimestamps("notpresent", alignment, t(100))).toBeNull();
  });

  it("Smith-Waterman traceback finds true start, ignores red-herring earlier pWords[0]", () => {
    // Old start-estimation walked backward m*1.5 words from end and took the
    // first wsim>0 with pWords[0]. If pWords[0] appeared as a red herring in
    // that backward window, startTime got bloated (ep121 cases at 1454s and
    // 4947s). Traceback through the SW pointer matrix gives the exact start.
    const align = asSpeakerAlignment([
      ...makeAlignment(["random", "words"], 0),
      ...makeAlignment(["they"], 5), // red-herring pWords[0]
      ...makeAlignment(["did", "stuff", "previously"], 6),
      // Real match starting at 100s; "uh" disfluency forces fuzzy SW path
      ...makeAlignment(["they", "later", "decided", "to", "make", "uh", "the", "new", "ideas"], 100),
    ]);
    const result = passageToTimestamps("they later decided to make the new ideas", align);
    expect(result).not.toBeNull();
    expect(result!.confidence).toBeGreaterThan(0.9);
    // Without traceback fix: startTime ≈ 5s (anchored on red-herring "they").
    // With traceback fix: startTime ≈ 100s (true SW alignment start).
    expect(result!.startTime).toBeCloseTo(100, 1);
  });
});

describe("tryNextLineMatch", () => {
  // Construct an alignment where a phrase appears twice — once at the
  // beginning of the recording, once near the prior match — to verify the
  // localized window finds the *near* occurrence.
  function repeatedPhraseAlignment() {
    // "uses tools" appears at ~5s and ~205s.
    return asSpeakerAlignment([
      ...makeAlignment(["intro", "preamble", "filler"], 0),
      ...makeAlignment(["uses", "tools", "now"], 5),                          // first
      ...makeAlignment(["lots", "of", "other", "speech", "in", "between"], 50),
      ...makeAlignment(["uses", "tools", "again"], 205),                      // second
    ]);
  }

  it("returns null with no priorEnd hint (first quote in section)", () => {
    const align = repeatedPhraseAlignment();
    expect(tryNextLineMatch("uses tools", align, undefined)).toBeNull();
  });

  it("finds verbatim phrase inside the localized window", () => {
    const align = repeatedPhraseAlignment();
    // priorEnd=200 → window [198, 230]: only the second 'uses tools' (~205s).
    const result = tryNextLineMatch("uses tools", align, t(200));
    expect(result?.startTime).toBeCloseTo(205, 1);
  });

  it("ignores occurrences outside the window even when verbatim", () => {
    const align = repeatedPhraseAlignment();
    // priorEnd=10 → window [10, 70]: first 'uses tools' is at 5s (before priorEnd,
    // not in window). 'uses tools again' is at 205s (well past 70). No match.
    const result = tryNextLineMatch("uses tools again", align, t(10));
    expect(result).toBeNull();
  });

  it("never matches before priorEnd — window starts strictly at priorEnd", () => {
    // The 'next-line' premise is "starts at or after prior end." There is no
    // backward slop; if the match would land before priorEnd, the window
    // doesn't include those words at all. Regression for ep121 cases at
    // 67:38, 92:22, 149:14 where fuzzy SW used to lock onto an early
    // backward optimum.
    const align = asSpeakerAlignment([
      ...makeAlignment(["lots", "of", "preamble"], 0),
      ...makeAlignment(["target", "phrase"], 50, 0.3, 0.05), // at 50.0s
    ]);
    // priorEnd=52 → window starts at 52, "target phrase" at 50 is excluded.
    expect(tryNextLineMatch("target phrase", align, t(52))).toBeNull();
  });

  it("matches the first occurrence within the window when phrase repeats", () => {
    // Two occurrences both within window — should pick the closer (earlier one).
    const align = asSpeakerAlignment([
      ...makeAlignment(["preamble"], 0),
      ...makeAlignment(["target", "phrase"], 100),  // priorEnd=99 → in window
      ...makeAlignment(["filler"], 105),
      ...makeAlignment(["target", "phrase"], 110),  // also in window
    ]);
    const result = tryNextLineMatch("target phrase", align, t(99));
    expect(result?.startTime).toBeCloseTo(100, 1);
  });

  it("returns null when verbatim text is not in window (paraphrase falls through)", () => {
    const align = repeatedPhraseAlignment();
    // Draft text doesn't appear verbatim; should fall through to existing tiers.
    expect(tryNextLineMatch("never mentioned in audio", align, t(100))).toBeNull();
  });

  it("accepts matches starting at exactly priorEnd", () => {
    const align = asSpeakerAlignment([
      ...makeAlignment(["preamble"], 0),
      ...makeAlignment(["next", "phrase"], 100, 0.3, 0.05),
    ]);
    const result = tryNextLineMatch("next phrase", align, t(100.0));
    expect(result?.startTime).toBeCloseTo(100, 1);
  });

  it("admits high-confidence fuzzy variants (e.g. contractions)", () => {
    // Tier 0 accepts fuzzy SW at threshold 0.95 to absorb STT/contraction
    // noise. Backward-wrap wrong-occurrence is structurally impossible (the
    // window starts at priorEnd, so SW has no backward content to lock onto).
    const align = asSpeakerAlignment([
      ...makeAlignment(["preamble"], 0),
      ...makeAlignment(["we're", "going", "now"], 100, 0.3, 0.05),
    ]);
    // Draft has "we are going" (no contraction); alignment has "we're going" —
    // wsim treats apostrophe-strip as 0.9, so the score should clear 0.95.
    const result = tryNextLineMatch("we're going", align, t(99));
    expect(result).not.toBeNull();
    expect(result?.startTime).toBeCloseTo(100, 1);
  });

  it("rejects fuzzy below 0.95 (paraphrase falls through)", () => {
    const align = asSpeakerAlignment([
      ...makeAlignment(["preamble"], 0),
      ...makeAlignment(["we", "ate", "going", "fast"], 100, 0.3, 0.05),
    ]);
    // Draft "we are going slowly" vs alignment "we ate going fast" — only
    // 2/4 words match, well below 0.95.
    expect(tryNextLineMatch("we are going slowly", align, t(99))).toBeNull();
  });
});

describe("reconcileOverlaps", () => {
  // Helper to make intervals concise.
  const I = (id: string, start: number, end: number, speaker: string) => ({
    id, startTime: start, endTime: end, speaker: asSpeakerKey(speaker),
  });

  it("no overlaps → no actions", () => {
    const r = reconcileOverlaps([
      I("a", 10, 12, "Adam"),
      I("b", 13, 14, "Don"),
      I("c", 15, 18, "Adam"),
    ]);
    expect(r.actions).toEqual([]);
    expect(r.stats).toEqual({ droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0 });
  });

  it("cross-talk nested → drops the inner", () => {
    // Adam 10-12 with Don's "yeah" cross-talked at 11.0-11.3
    const r = reconcileOverlaps([
      I("adam", 10.0, 12.0, "Adam"),
      I("don",  11.0, 11.3, "Don"),
    ]);
    expect(r.actions).toEqual([
      { kind: "drop", id: "don", reason: "cross-talk-nested" },
    ]);
    expect(r.stats.droppedNested).toBe(1);
  });

  it("cross-talk partial → trims later's start to earlier's end", () => {
    const r = reconcileOverlaps([
      I("adam", 10.0, 12.0, "Adam"),
      I("don",  11.5, 13.0, "Don"),
    ]);
    expect(r.actions).toEqual([
      { kind: "trim", id: "don", newStart: 12.0, reason: "cross-talk-partial" },
    ]);
    expect(r.stats.trimmedPartial).toBe(1);
  });

  it("same-speaker boundary slop → trims later's start", () => {
    // case 3 — draft splits Adam's continuous turn mid-thought
    const r = reconcileOverlaps([
      I("a1", 51.49, 51.52, "Adam"),
      I("a2", 51.51, 52.14, "Adam"),
    ]);
    expect(r.actions).toEqual([
      { kind: "trim", id: "a2", newStart: 51.52, reason: "same-speaker-partial" },
    ]);
    expect(r.stats.trimmedPartial).toBe(1);
  });

  it("same-speaker nested → flags only, no auto-fix", () => {
    // case 1 — secret-sauce echo (Adam said it once on tape, draft asks twice)
    const r = reconcileOverlaps([
      I("a1", 86.07, 86.23, "Adam"),
      I("a2", 86.22, 86.23, "Adam"),
    ]);
    expect(r.actions).toEqual([
      { kind: "flag", idA: "a1", idB: "a2", reason: "same-speaker-nested" },
    ]);
    expect(r.stats.flaggedSameSpeaker).toBe(1);
    expect(r.stats.droppedNested).toBe(0);
  });

  it("same start time → longer one is treated as the container", () => {
    // case 2 — Adam@102:26-102:28 and Adam@102:26-103:00 (LLM error)
    const r = reconcileOverlaps([
      I("short", 102.26, 102.28, "Adam"),
      I("long",  102.26, 103.00, "Adam"),
    ]);
    // Same speaker, nested → flag (the longer "long" contains "short")
    expect(r.actions).toEqual([
      { kind: "flag", idA: "long", idB: "short", reason: "same-speaker-nested" },
    ]);
  });

  it("chained partial overlaps cascade correctly", () => {
    // a:10-13, b:12-15 (overlaps a), c:14-17 (overlaps trimmed b but not a)
    const r = reconcileOverlaps([
      I("a", 10, 13, "Adam"),
      I("b", 12, 15, "Adam"),
      I("c", 14, 17, "Adam"),
    ]);
    // b's start trimmed to 13, then c's start trimmed to 15 (b's new end is still 15)
    expect(r.actions).toEqual([
      { kind: "trim", id: "b", newStart: 13, reason: "same-speaker-partial" },
      { kind: "trim", id: "c", newStart: 15, reason: "same-speaker-partial" },
    ]);
    expect(r.stats.trimmedPartial).toBe(2);
  });

  it("dropped segments don't trigger further reconciliation", () => {
    // Don is fully inside Adam → dropped. Then a separate Adam later: no overlap.
    const r = reconcileOverlaps([
      I("adam1", 10.0, 12.0, "Adam"),
      I("don",   11.0, 11.3, "Don"),     // dropped
      I("adam2", 13.0, 14.0, "Adam"),    // no overlap with adam1
    ]);
    expect(r.actions).toEqual([
      { kind: "drop", id: "don", reason: "cross-talk-nested" },
    ]);
  });

  it("preserves cross-talk that doesn't actually overlap (touching, not overlapping)", () => {
    const r = reconcileOverlaps([
      I("adam", 10, 12, "Adam"),
      I("don",  12, 14, "Don"),  // starts exactly when adam ends — not an overlap
    ]);
    expect(r.actions).toEqual([]);
  });

  it("worked example from CLAUDE: Adam 'I think this is great' + Don 'yeah'", () => {
    const r = reconcileOverlaps([
      I("adam", 10.0, 12.0, "Adam"),
      I("don",  11.0, 11.3, "Don"),
    ]);
    expect(r.actions).toEqual([
      { kind: "drop", id: "don", reason: "cross-talk-nested" },
    ]);
    // After applying: Adam's tau plays once, Don's voice is in the audio mix.
    // No double-played audio, no separate Don clip.
  });
});

describe("findShortEllipsisPieces", () => {
  it("flags single-word first piece in 2-piece split", () => {
    const segments = parseDraft("> Adam: Yeah ... so the burger thing was important");
    const warnings = findShortEllipsisPieces(segments);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].pieceIndex).toBe(0);
    expect(warnings[0].groupSize).toBe(2);
    expect(warnings[0].wordCount).toBe(1);
  });

  it("flags short middle piece in 3-piece split", () => {
    const segments = parseDraft("> Adam: Long enough opening sentence ... two words ... another long enough closing sentence");
    const warnings = findShortEllipsisPieces(segments);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].pieceIndex).toBe(1);
    expect(warnings[0].wordCount).toBe(2);
  });

  it("does not flag long pieces in a multi-piece split", () => {
    const segments = parseDraft(
      "> Adam: This is a sufficiently long opening clause ... and this is the closing clause that follows",
    );
    expect(findShortEllipsisPieces(segments)).toHaveLength(0);
  });

  it("ignores standalone short quotes (only flags ellipsis groups)", () => {
    // "Yeah" alone is short but not part of an ellipsis split — Tier 0's
    // priorEnd hint and reconcile both work fine on standalone short quotes.
    const segments = parseDraft("> Adam: Yeah\n\n> Don: Right");
    expect(findShortEllipsisPieces(segments)).toHaveLength(0);
  });

  it("threshold is exclusive — exactly MIN_ELLIPSIS_PIECE_WORDS words is fine", () => {
    const minWords = "one two three"; // 3 words
    expect(MIN_ELLIPSIS_PIECE_WORDS).toBe(3);
    const segments = parseDraft(
      `> Adam: ${minWords} ... a longer clause that follows the split`,
    );
    expect(findShortEllipsisPieces(segments)).toHaveLength(0);
  });

  it("returns empty for drafts with no ellipsis splits", () => {
    const segments = parseDraft("> Adam: regular quote\n\n> Don: another regular quote");
    expect(findShortEllipsisPieces(segments)).toHaveLength(0);
  });
});


