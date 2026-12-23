import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { sliceFormattedWords } from "../lib/text/resolve-formatted-words";
import { formattedWordsForComposition } from "../lib/comp-words.js";
import { asSeqWords, type RefWords } from "../lib/text-layer.js";
import { makeTau } from "../lib/doc-helpers";
import type { FormattedWord, Tau } from "../lib/types";

/** A words-by-ref map whose lists stand for sequence words. */
const seqMap = (entries: [string, FormattedWord[]][]) => new Map<string, RefWords>(entries.map(([k, v]) => [k, asSeqWords(v)]));

// ─── Helpers ────────────────────────────────────────────────────────────────

function fw(
  bare: string,
  startTime: number,
  endTime: number,
  formatted?: string,
  trailing = " ",
): FormattedWord {
  return {
    bare,
    formatted: formatted ?? bare,
    startTime,
    endTime,
    trailing,
  };
}

function audioTau(
  text: string,
  offset: number,
  duration: number,
  mediaRefId = "seq1",
): Tau {
  return makeTau({ text, mediaRefId, offset: asRef(offset), duration });
}

function spacerTau(duration: number): Tau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

// ─── sliceFormattedWords ────────────────────────────────────────────────────

describe("sliceFormattedWords", () => {
  const words = [
    fw("hello", 0, 1),
    fw("world", 1, 1.5),
    fw("goodbye", 1.5, 2),
    fw("end", 2, 3),
  ];

  it("slices words fully within range", () => {
    const result = sliceFormattedWords(words, 1, 1);
    expect(result.map((w) => w.bare)).toEqual(["world", "goodbye"]);
  });

  it("keeps boundary words by 50% occupancy (matches Descript's d3 slice)", () => {
    const result = sliceFormattedWords(words, 0.5, 1);
    // "hello" [0, 1]: 50% of its 1s duration falls inside [0.5, 1.5] — kept.
    // "world" [1, 1.5]: fully inside — kept.
    expect(result.map((w) => w.bare)).toEqual(["hello", "world"]);
  });

  it("drops boundary words with <50% occupancy", () => {
    // "hello" [0, 1]: only 25% (0.25s of 1s) inside [0.75, 1.5] — dropped.
    // "world" [1, 1.5]: fully inside — kept.
    const result = sliceFormattedWords(words, 0.75, 0.75);
    expect(result.map((w) => w.bare)).toEqual(["world"]);
  });

  it("returns empty for no words in range", () => {
    expect(sliceFormattedWords(words, 5, 1)).toEqual([]);
  });

  it("returns empty for empty input", () => {
    expect(sliceFormattedWords([] as FormattedWord[], 0, 10)).toEqual([]);
  });
});

// ─── formattedWordsForComposition ───────────────────────────────────────────

describe("formattedWordsForComposition", () => {
  it("single-sequence composition — slices correctly", () => {
    const taus = [audioTau("World, goodbye.", 1, 1, "seq1")];
    const seqWords = seqMap([
      [
        "seq1",
        [
          fw("hello", 0, 1),
          fw("world", 1, 1.5),
          fw("goodbye", 1.5, 2),
          fw("end", 2, 3),
        ],
      ],
    ]);

    const result = formattedWordsForComposition(taus, seqWords);
    expect(result).toHaveLength(2);
    expect(result[0].bare).toBe("world");
    expect(result[0].formatted).toBe("World,");
    expect(result[1].bare).toBe("goodbye");
    expect(result[1].formatted).toBe("goodbye.");
  });

  it("multi-sequence — taus route to different sequences", () => {
    const taus = [
      audioTau("Hello.", 0, 1, "seq1"),
      audioTau("Goodbye.", 0, 1, "seq2"),
    ];
    const seqWords = seqMap([
      ["seq1", [fw("hello", 0, 1)]],
      ["seq2", [fw("goodbye", 0, 1)]],
    ]);

    const result = formattedWordsForComposition(taus, seqWords);
    expect(result).toHaveLength(2);
    expect(result[0].bare).toBe("hello");
    expect(result[0].formatted).toBe("Hello.");
    expect(result[1].bare).toBe("goodbye");
    expect(result[1].formatted).toBe("Goodbye.");
  });

  it("spacer/blocked/script taus — skipped", () => {
    const audio = audioTau("Hello.", 0, 1, "seq1");
    const spacer = spacerTau(0.5);
    const blocked = audioTau("Blocked.", 1, 1, "seq1");
    blocked.isBlocked = true;
    const script = makeTau({
      text: "narration",
      duration: 1,
      isScriptClip: true,
    });

    const taus = [audio, spacer, blocked, script];
    const seqWords = seqMap([
      [
        "seq1",
        [fw("hello", 0, 1), fw("blocked", 1, 2)],
      ],
    ]);

    const result = formattedWordsForComposition(taus, seqWords);
    expect(result).toHaveLength(1);
    expect(result[0].bare).toBe("hello");
    expect(result[0].formatted).toBe("Hello.");
  });

  it("tau text has different formatting — composition formatting wins", () => {
    const taus = [audioTau("Hello,", 0, 1, "seq1")];
    const seqWords = seqMap([
      ["seq1", [fw("hello", 0, 1, "hello")]],
    ]);

    const result = formattedWordsForComposition(taus, seqWords);
    expect(result).toHaveLength(1);
    expect(result[0].formatted).toBe("Hello,");
    expect(result[0].bare).toBe("hello");
  });

  it("empty sequence words for mediaRefId — returns empty for that tau", () => {
    const taus = [audioTau("Hello.", 0, 1, "missing-seq")];
    const seqWords = seqMap([["seq1", [fw("hello", 0, 1)]]]);

    const result = formattedWordsForComposition(taus, seqWords);
    expect(result).toHaveLength(0);
  });
});

// ─── Stale (subtractive-only) comp tau text ─────────────────────────────────
// Comp tau text can only ever LOSE words: carveText (lib/store/apply-edits.ts)
// distributes the ORIGINAL tau's words across new specs, so widening a clip never
// re-adds the words it now covers. These pin what the composition reports when the
// stored text no longer describes the tau's own span — the case that made the FST
// fold go silent on exactly the clips just edited.
describe("formattedWordsForComposition — stale tau text", () => {
  const seqWords = [
    fw("hello", 0, 1),
    fw("there", 1, 2),
    fw("friend", 2, 3),
    fw("again", 3, 4),
  ];
  const byId = seqMap([["seq1", seqWords]]);

  it("recovers words the stored text ran out on", () => {
    // Text names 2 words; the span covers 4 — what a widened clip looks like. Strict
    // lockstep throws on the 2 unmatched alignment words, and the old `continue` then
    // dropped all four, so widening a clip made it show FEWER words than before.
    const out = formattedWordsForComposition([audioTau("hello there", 0, 4)], byId);
    expect(out.map((w) => w.bare)).toEqual(["hello", "there", "friend", "again"]);
  });

  it("recovers bare — composition formatting is the cost", () => {
    // Formatting (caps, punctuation) lives only in the stale comp text, so a recovered
    // clip renders plain. Documented tradeoff, pinned so it isn't mistaken for a bug.
    const out = formattedWordsForComposition([audioTau("Hello, there", 0, 4)], byId);
    expect(out[0].formatted).toBe("hello");
    expect(out.map((w) => w.bare)).toEqual(["hello", "there", "friend", "again"]);
  });

  it("recovers the whole span when the text drifts outright (pairing throws)", () => {
    // Text has a word the alignment doesn't — a hard mismatch, not a short list.
    const out = formattedWordsForComposition([audioTau("completely different words here", 0, 4)], byId);
    expect(out.map((w) => w.bare)).toEqual(["hello", "there", "friend", "again"]);
  });

  it("leaves a fully-matching tau untouched", () => {
    const out = formattedWordsForComposition([audioTau("hello there friend again", 0, 4)], byId);
    expect(out.map((w) => w.bare)).toEqual(["hello", "there", "friend", "again"]);
    expect(out).toHaveLength(4);   // no duplication from the recovery path
  });

  it("does not invent words beyond the tau's own span", () => {
    const out = formattedWordsForComposition([audioTau("hello", 0, 2)], byId);
    expect(out.map((w) => w.bare)).toEqual(["hello", "there"]);
  });
});
