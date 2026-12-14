// sync.test.ts — test cases for LCS-based sync alignment

import { describe, it, expect } from "vitest";
import { normalizeWord, extractSpokenWords, applyAlignment, syncResult, type Caption } from "../src/compiler/sync.js";

// Build a synthetic transcript with evenly-spaced 500ms words
// "the cat sat on the mat" → 6 captions at 0-500, 500-1000, ...
function makeTranscript(words: string[]): Caption[] {
  return words.map((w, i) => ({
    text: i === 0 ? w : ` ${w}`,
    startMs: i * 500,
    endMs: (i + 1) * 500,
    timestampMs: i * 500,
    confidence: 1,
  }));
}

function wordsOf(captions: Caption[]): string[] {
  return captions.map((c) => c.text.trim());
}

// ~40 words, resembles a real transcript chunk.
// Timings: 500ms per word, 0-20000ms total.
const PARAGRAPH = makeTranscript([
  "how",
  "quickly",
  "can",
  "we",
  "spot", // 0-2500
  "a",
  "compliance",
  "problem",
  "in",
  "our", // 2500-5000
  "cloud",
  "account",
  "I",
  "asked",
  "Hal", // 5000-7500
  "do",
  "we",
  "have",
  "any",
  "compliance", // 7500-10000
  "problems",
  "and",
  "it's",
  "gonna",
  "start", // 10000-12500
  "scanning",
  "the",
  "cloud",
  "account",
  "what", // 12500-15000
  "is",
  "found",
  "right,",
  "is",
  "my", // 15000-17500
  "bastion",
  "host",
  "and",
  "look",
  "at", // 17500-20000
]);

describe("sync alignment", () => {
  // ============================================================
  // normalize
  // ============================================================

  describe("normalize", () => {
    it("lowercase and strip punctuation", () => {
      expect(normalizeWord("Hello")).toBe("hello");
      expect(normalizeWord("world,")).toBe("world");
      expect(normalizeWord("it's")).toBe("it's");
      expect(normalizeWord('"What"')).toBe("what");
      expect(normalizeWord("VPC.")).toBe("vpc");
    });
  });

  // ============================================================
  // extractSpokenWords
  // ============================================================

  describe("extractSpokenWords", () => {
    it("strips directives and formatting", () => {
      const script = `VIDEO host.mp4

> panel tiktok

The **cat** sat on the mat.
> [1]: pop cat

// this is a comment
> panel clean

And the [dog|🐕] ran home.
`;

      const words = extractSpokenWords(script);
      expect(words.join(" ")).toBe("The cat sat on the mat. And the dog ran home.");
    });

    it("strips italic and underline markers", () => {
      const words = extractSpokenWords("So I built an _AI running coach._ on __Kubernetes__\n");
      expect(words.join(" ")).toBe("So I built an AI running coach. on Kubernetes");
    });
  });

  // ============================================================
  // Identity — no changes
  // ============================================================

  it("identity: script matches transcript exactly", () => {
    const transcript = makeTranscript(["the", "cat", "sat"]);
    const scriptWords = ["the", "cat", "sat"];
    const { matches, inserts, deletes, corrections } = syncResult(scriptWords, transcript);

    expect(matches).toBe(3);
    expect(inserts).toBe(0);
    expect(deletes).toBe(0);
    expect(corrections).toBe(0);
  });

  // ============================================================
  // Punctuation correction
  // ============================================================

  it("punctuation: 'cat,' in transcript matched by 'cat' in script", () => {
    const transcript = makeTranscript(["the", "cat,", "sat"]);
    const scriptWords = ["the", "cat", "sat"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    expect(matches).toBe(3);
    expect(inserts).toBe(0);
    expect(deletes).toBe(0);

    // Verify text is updated but timing preserved
    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(result[1].text.trim()).toBe("cat");
    expect(result[1].startMs).toBe(500);
    expect(result[1].endMs).toBe(1000);
  });

  // ============================================================
  // Case correction
  // ============================================================

  it("case: 'VPC' in script matches 'vpc' in transcript", () => {
    const transcript = makeTranscript(["the", "vpc", "is"]);
    const scriptWords = ["the", "VPC", "is"];
    const { matches, corrections } = syncResult(scriptWords, transcript);

    expect(matches).toBe(3);
    expect(corrections).toBe(1);

    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(result[1].text.trim()).toBe("VPC");
  });

  // ============================================================
  // Single deletion (filler word)
  // ============================================================

  it("delete: remove filler word 'right,'", () => {
    const transcript = makeTranscript(["what", "is", "right,", "the", "problem"]);
    const scriptWords = ["what", "is", "the", "problem"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    expect(matches).toBe(4);
    expect(inserts).toBe(0);
    expect(deletes).toBe(1);

    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(result.length).toBe(4);
    expect(wordsOf(result).join(" ")).toBe("what is the problem");

    // "the" should keep its original timing (1500-2000), not shift
    expect(result[2].startMs).toBe(1500);
    expect(result[2].endMs).toBe(2000);
  });

  // ============================================================
  // Single insertion
  // ============================================================

  it("insert: add word 'actual' mid-sentence", () => {
    const transcript = makeTranscript(["the", "big", "problem"]);
    const scriptWords = ["the", "actual", "big", "problem"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    expect(matches).toBe(3);
    expect(inserts).toBe(1);
    expect(deletes).toBe(0);

    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(result.length).toBe(4);
    expect(wordsOf(result).join(" ")).toBe("the actual big problem");

    // "actual" should be interpolated between "the" (end=500) and "big" (start=500)
    // Gap is 0ms, so it gets 0ms duration (squeezed)
    const actual = result[1];
    expect(actual.startMs).toBe(500);
    expect(actual.confidence).toBe(0);
  });

  // ============================================================
  // Insertion with real gap
  // ============================================================

  it("insert: interpolated timing splits gap evenly", () => {
    const transcript: Caption[] = [
      { text: "the", startMs: 0, endMs: 400, timestampMs: 0, confidence: 1 },
      { text: " problem", startMs: 1000, endMs: 1500, timestampMs: 1000, confidence: 1 },
    ];
    const scriptWords = ["the", "actual", "problem"];
    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);

    // "actual" fills the gap between end=400 and start=1000 → 400-1000
    expect(result[1].startMs).toBe(400);
    expect(result[1].endMs).toBe(1000);
  });

  it("insert: two inserted words split gap evenly", () => {
    const transcript: Caption[] = [
      { text: "the", startMs: 0, endMs: 400, timestampMs: 0, confidence: 1 },
      { text: " problem", startMs: 1600, endMs: 2000, timestampMs: 1600, confidence: 1 },
    ];
    const scriptWords = ["the", "very", "real", "problem"];
    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);

    // Gap: 400 to 1600 = 1200ms, split into 2 → 600ms each
    expect(result[1].startMs).toBe(400);
    expect(result[1].endMs).toBe(1000);
    expect(result[2].startMs).toBe(1000);
    expect(result[2].endMs).toBe(1600);
  });

  // ============================================================
  // Word replacement (1:1 — delete + insert)
  // ============================================================

  it("replace: swap one word for another", () => {
    const transcript = makeTranscript(["the", "big", "cat"]);
    const scriptWords = ["the", "huge", "cat"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    expect(matches).toBe(2);
    expect(inserts).toBe(1);
    expect(deletes).toBe(1);

    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(wordsOf(result).join(" ")).toBe("the huge cat");
  });

  // ============================================================
  // Word split (1 word → 2 words)
  // ============================================================

  it("split: 'cannot' → 'can not'", () => {
    const transcript = makeTranscript(["we", "cannot", "stop"]);
    const scriptWords = ["we", "can", "not", "stop"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    // "cannot" doesn't normalize-match "can" or "not", so it's deleted
    // "can" and "not" are inserted
    expect(matches).toBe(2);
    expect(inserts).toBe(2);
    expect(deletes).toBe(1);

    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);
    expect(result.length).toBe(4);
    expect(wordsOf(result).join(" ")).toBe("we can not stop");
  });

  // ============================================================
  // Insert at start
  // ============================================================

  it("insert at start: add word before transcript begins", () => {
    const transcript = makeTranscript(["cat", "sat"]);
    const scriptWords = ["the", "cat", "sat"];
    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);

    expect(result.length).toBe(3);
    expect(wordsOf(result).join(" ")).toBe("the cat sat");

    // "the" is inserted before "cat" (start=0), so it gets negative-clamped timing
    expect(result[0].startMs).toBeGreaterThanOrEqual(0);
    expect(result[0].endMs).toBeLessThanOrEqual(result[1].startMs);
  });

  // ============================================================
  // Insert at end
  // ============================================================

  it("insert at end: add word after transcript ends", () => {
    const transcript = makeTranscript(["the", "cat"]);
    const scriptWords = ["the", "cat", "today"];
    const { ops } = syncResult(scriptWords, transcript);
    const result = applyAlignment(ops, scriptWords, transcript);

    expect(result.length).toBe(3);
    // "today" should start at cat's endMs (1000)
    expect(result[2].startMs).toBe(1000);
    expect(result[2].endMs).toBe(1300);
  });

  // ============================================================
  // Multiple deletions
  // ============================================================

  it("delete multiple: remove two filler words", () => {
    const transcript = makeTranscript(["so", "like", "the", "you", "know", "problem"]);
    const scriptWords = ["so", "the", "problem"];
    const { matches, inserts, deletes } = syncResult(scriptWords, transcript);

    expect(matches).toBe(3);
    expect(deletes).toBe(3);
    expect(inserts).toBe(0);
  });

  // ============================================================
  // Realistic: multi-edit session (passes)
  // ============================================================

  it("realistic: scattered edits across paragraph — accepted", () => {
    const scriptWords = [
      "how",
      "quickly",
      "can",
      "we",
      "spot",
      "a",
      "compliance",
      "actual",
      "problem",
      "in",
      "our",
      "cloud",
      "account",
      "I",
      "asked",
      "Hal",
      "do",
      "we",
      "have",
      "any",
      "compliance",
      "problems",
      "and",
      "it's",
      "going",
      "to",
      "start",
      "scanning",
      "the",
      "cloud",
      "account",
      "what",
      "is",
      "found",
      "is",
      "my",
      "bastion",
      "host",
      "and",
      "look",
    ];

    const { matches, inserts, deletes, badWindow } = syncResult(scriptWords, PARAGRAPH);

    expect(matches).toBeGreaterThanOrEqual(34);
    expect(inserts).toBeGreaterThanOrEqual(3);
    expect(deletes).toBeGreaterThanOrEqual(2);
    expect(badWindow).toBeNull();

    const { ops } = syncResult(scriptWords, PARAGRAPH);
    const result = applyAlignment(ops, scriptWords, PARAGRAPH);
    expect(wordsOf(result).join(" ")).toBe(scriptWords.join(" "));

    // Timing sanity: monotonically non-decreasing
    for (let i = 1; i < result.length; i++) {
      expect(result[i].startMs).toBeGreaterThanOrEqual(result[i - 1].startMs);
    }

    // Matched words should keep original timings
    expect(result[0].startMs).toBe(0);
    const hal = result.find((c) => c.text.trim() === "Hal");
    expect(hal?.startMs).toBe(7000);

    // Inserted words should have confidence=0
    const inserted = result.filter((c) => c.confidence === 0);
    expect(inserted.length).toBeGreaterThanOrEqual(3);
  });

  // ============================================================
  // Realistic: one sentence rewritten — REJECTED by window
  // ============================================================

  it("realistic: rewrite one sentence in paragraph — rejected", () => {
    const scriptWords = [
      "how",
      "quickly",
      "can",
      "we",
      "spot",
      "a",
      "compliance",
      "problem",
      "in",
      "our",
      "cloud",
      "account",
      "I",
      "asked",
      "Hal",
      // rewritten sentence (6 words → 6 completely different words)
      "please",
      "check",
      "for",
      "security",
      "audit",
      "issues",
      "and",
      "it's",
      "gonna",
      "start",
      "scanning",
      "the",
      "cloud",
      "account",
      "what",
      "is",
      "found",
      "right,",
      "is",
      "my",
      "bastion",
      "host",
      "and",
      "look",
      "at",
    ];

    const { badWindow } = syncResult(scriptWords, PARAGRAPH);

    expect(badWindow).not.toBeNull();
    if (badWindow) {
      expect(badWindow.ratio).toBeGreaterThan(0.5);
    }
  });

  // ============================================================
  // Realistic: half the paragraph rewritten — rejected
  // ============================================================

  it("realistic: rewrite half the paragraph — rejected", () => {
    const scriptWords = [
      "how",
      "quickly",
      "can",
      "we",
      "spot",
      "a",
      "compliance",
      "problem",
      "in",
      "our",
      // everything below is completely different (30 new words)
      "the",
      "infrastructure",
      "team",
      "deployed",
      "a",
      "new",
      "kubernetes",
      "cluster",
      "with",
      "autoscaling",
      "enabled",
      "across",
      "three",
      "availability",
      "zones",
      "monitoring",
      "dashboards",
      "showed",
      "healthy",
      "metrics",
      "until",
      "the",
      "load",
      "balancer",
      "configuration",
      "caused",
      "intermittent",
      "five",
      "hundred",
      "errors",
    ];

    const { badWindow } = syncResult(scriptWords, PARAGRAPH);

    expect(badWindow).not.toBeNull();
  });

  // ============================================================
  // Realistic: complete rewrite — rejected
  // ============================================================

  it("realistic: complete rewrite of paragraph — rejected", () => {
    const scriptWords = [
      "kubernetes",
      "operators",
      "provide",
      "declarative",
      "management",
      "of",
      "custom",
      "resources",
      "through",
      "controller",
      "patterns",
      "implementing",
      "reconciliation",
      "loops",
      "that",
      "continuously",
      "monitor",
      "desired",
      "state",
      "versus",
      "actual",
      "state",
      "triggering",
      "automated",
      "remediation",
      "workflows",
      "when",
      "drift",
      "is",
      "detected",
      "across",
      "distributed",
      "infrastructure",
      "spanning",
      "multiple",
      "regions",
      "and",
      "availability",
      "zones",
      "globally",
    ];

    const { badWindow } = syncResult(scriptWords, PARAGRAPH);

    expect(badWindow).not.toBeNull();
  });

  // ============================================================
  // Realistic: compound edit with two edit sites — accepted
  // ============================================================

  it("realistic: compound edit preserves monotonic timing", () => {
    const scriptWords = [
      "how",
      "quickly",
      "can",
      "we",
      "spot",
      "a",
      "compliance",
      "problem",
      "in",
      "our",
      "cloud",
      "account",
      "I",
      "asked",
      "Hal",
      "do",
      "we",
      "have",
      "any",
      "compliance",
      "problems",
      "and",
      "it's",
      "going",
      "to",
      "begin",
      "scanning",
      "the",
      "cloud",
      "account",
      "what",
      "is",
      "found",
      "is",
      "my",
      "bastion",
      "host",
      "and",
      "look",
      "at",
    ];

    const { ops, badWindow } = syncResult(scriptWords, PARAGRAPH);
    expect(badWindow).toBeNull();

    const result = applyAlignment(ops, scriptWords, PARAGRAPH);
    expect(wordsOf(result).join(" ")).toBe(scriptWords.join(" "));

    // Every timestamp must be >= the previous one
    for (let i = 1; i < result.length; i++) {
      expect(result[i].startMs).toBeGreaterThanOrEqual(result[i - 1].startMs);
    }

    // Inserted words between two edit sites should not overlap
    const begin = result.find((c) => c.text.trim() === "begin");
    const scanning = result.find((c) => c.text.trim() === "scanning");
    expect(begin).toBeDefined();
    expect(scanning).toBeDefined();
    expect(begin!.endMs).toBeLessThanOrEqual(scanning!.startMs);
  });

  // ============================================================
  // Confidence marker
  // ============================================================

  it("confidence: inserted words get confidence=0, matched keep original", () => {
    const scriptWords = ["how", "quickly", "can", "easily", "we", "spot"];
    const { ops } = syncResult(scriptWords, PARAGRAPH);
    const result = applyAlignment(ops, scriptWords, PARAGRAPH);

    // "easily" is inserted
    expect(result[3].text.trim()).toBe("easily");
    expect(result[3].confidence).toBe(0);
    // "how" is matched
    expect(result[0].confidence).toBe(1);
  });
});
