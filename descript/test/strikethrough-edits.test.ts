import { asRef, type RefT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { diffStrikethrough } from "../lib/strikethrough-edits.js";
import { pairTextWithAlignment } from "../lib/text/formatted-word.js";
import type { Tau, AlignmentWord, FormattedWord } from "../lib/types.js";
import type { MappedSegment } from "../lib/script-convert.js";

function makeWord(word: string, start: number, end: number): AlignmentWord<RefT> {
  return { word, startTime: asRef(start), endTime: asRef(end) };
}

function makeTau(id: string, text: string, offset: number, duration: number, mediaRefId = "ref-a"): Tau {
  return {
    id,
    text: { string: text + "\n", attributes: [] },
    audioSegment: {
      mediaRefId,
      offset: asRef(offset),
      duration,
      gain: 1,
      speed: 1,
    },
  };
}

function mapped(tau: Tau, text: string): MappedSegment {
  return {
    segment: { type: "speech" as const, text },
    tau,
  };
}

/** Build formattedWords from alignment and tau text (same as formattedWordsForComposition would). */
function buildFormattedWords(alignment: AlignmentWord<RefT>[], tauText: string, offset: number, duration: number): FormattedWord<RefT>[] {
  const end = offset + duration;
  const words = alignment.filter(w => w.startTime >= offset && w.endTime <= end);
  try {
    return pairTextWithAlignment(tauText + "\n", words);
  } catch {
    return [];
  }
}

describe("diffStrikethrough", () => {
  const alignment: AlignmentWord<RefT>[] = [
    makeWord("hello", 0, 1),
    makeWord("um", 1, 1.5),
    makeWord("world", 1.5, 2.5),
    makeWord("goodbye", 3, 4),
    makeWord("moon", 4, 5),
  ];
  // Per-ref source words (diffStrikethrough slices by the tau's mediaRefId)
  const compWords = new Map<string, FormattedWord<RefT>[]>([["ref-a", [
    ...buildFormattedWords(alignment, "hello um world", 0, 2.5),
    ...buildFormattedWords(alignment, "goodbye moon", 3, 2),
  ]]]);

  it("returns empty edits when no strikethrough regions", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    // No ~~ markers — text unchanged
    const editedSegments = [{ type: "speech" as const, text: "hello um world" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toEqual([]);
  });

  it("splits tau into blocked and unblocked spans", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    // "um" is struck through
    const editedSegments = [{ type: "speech" as const, text: "hello ~~um~~ world" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;

    expect(edits[0].tauId).toBe("t1");
    const newTaus = edits[0].newTaus;
    expect(newTaus).toHaveLength(3);

    // First span: "hello" (unblocked)
    expect(newTaus[0].isBlocked).toBeUndefined();
    expect(newTaus[0].offset).toBe(0);
    expect(newTaus[0].duration).toBe(1); // hello: 0-1
    expect(newTaus[0].mediaRefId).toBe("ref-a");

    // Second span: "um" (blocked)
    expect(newTaus[1].isBlocked).toBe(true);
    expect(newTaus[1].offset).toBe(1);
    expect(newTaus[1].duration).toBe(0.5); // um: 1-1.5

    // Third span: "world" (unblocked)
    expect(newTaus[2].isBlocked).toBeUndefined();
    expect(newTaus[2].offset).toBe(1.5);
    expect(newTaus[2].duration).toBe(1); // world: 1.5-2.5
  });

  it("blocks entire tau when all words struck through", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    const editedSegments = [{ type: "speech" as const, text: "~~hello um world~~" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;

    expect(edits[0].newTaus).toHaveLength(1);
    expect(edits[0].newTaus[0].isBlocked).toBe(true);
    expect(edits[0].newTaus[0].offset).toBe(0);
    expect(edits[0].newTaus[0].duration).toBe(2.5);
  });

  it("handles multiple strikethrough regions in one tau", () => {
    const words: AlignmentWord<RefT>[] = [
      makeWord("a", 0, 1),
      makeWord("b", 1, 2),
      makeWord("c", 2, 3),
      makeWord("d", 3, 4),
      makeWord("e", 4, 5),
    ];
    const abcdeWords = new Map<string, FormattedWord<RefT>[]>([["ref-a", buildFormattedWords(words, "a b c d e", 0, 5)]]);

    const tau1 = makeTau("t1", "a b c d e", 0, 5);
    const origMapped: MappedSegment[] = [mapped(tau1, "a b c d e")];
    // Strike "b" and "d"
    const editedSegments = [{ type: "speech" as const, text: "a ~~b~~ c ~~d~~ e" }];

    const edits = diffStrikethrough(origMapped, editedSegments, abcdeWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;

    const newTaus = edits[0].newTaus;
    expect(newTaus).toHaveLength(5);

    // a: unblocked
    expect(newTaus[0].isBlocked).toBeUndefined();
    expect(newTaus[0].offset).toBe(0);

    // b: blocked
    expect(newTaus[1].isBlocked).toBe(true);
    expect(newTaus[1].offset).toBe(1);

    // c: unblocked
    expect(newTaus[2].isBlocked).toBeUndefined();
    expect(newTaus[2].offset).toBe(2);

    // d: blocked
    expect(newTaus[3].isBlocked).toBe(true);
    expect(newTaus[3].offset).toBe(3);

    // e: unblocked
    expect(newTaus[4].isBlocked).toBeUndefined();
    expect(newTaus[4].offset).toBe(4);
  });

  it("preserves speed and gain from original tau", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    tau1.audioSegment!.speed = 2;
    tau1.audioSegment!.gain = 0.5;
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    const editedSegments = [{ type: "speech" as const, text: "hello ~~um~~ world" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    if (edits[0].type !== "replaceTau") return;

    for (const spec of edits[0].newTaus) {
      expect(spec.speed).toBe(2);
      expect(spec.gain).toBe(0.5);
    }
  });

  it("handles tau with no changes among others with changes", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const tau2 = makeTau("t2", "goodbye moon", 3, 2);
    const origMapped: MappedSegment[] = [
      mapped(tau1, "hello um world"),
      mapped(tau2, "goodbye moon"),
    ];
    // Only tau1 has strikethrough
    const editedSegments = [
      { type: "speech" as const, text: "hello ~~um~~ world" },
      { type: "speech" as const, text: "goodbye moon" },
    ];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;
    expect(edits[0].tauId).toBe("t1");
  });

  it("skips taus without mediaRefId", () => {
    const tau1: Tau = {
      id: "t1",
      text: { string: "narration\n", attributes: [] },
      // no audioSegment
    };
    const origMapped: MappedSegment[] = [mapped(tau1, "narration")];
    const editedSegments = [{ type: "speech" as const, text: "~~narration~~" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toEqual([]);
  });

  it("handles strikethrough at start of text", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    const editedSegments = [{ type: "speech" as const, text: "~~hello~~ um world" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;

    expect(edits[0].newTaus).toHaveLength(2);
    // "hello" blocked
    expect(edits[0].newTaus[0].isBlocked).toBe(true);
    expect(edits[0].newTaus[0].offset).toBe(0);
    expect(edits[0].newTaus[0].duration).toBe(1);
    // "um world" unblocked
    expect(edits[0].newTaus[1].isBlocked).toBeUndefined();
    expect(edits[0].newTaus[1].offset).toBe(1);
  });

  it("handles strikethrough at end of text", () => {
    const tau1 = makeTau("t1", "hello um world", 0, 2.5);
    const origMapped: MappedSegment[] = [mapped(tau1, "hello um world")];
    const editedSegments = [{ type: "speech" as const, text: "hello um ~~world~~" }];

    const edits = diffStrikethrough(origMapped, editedSegments, compWords);
    expect(edits).toHaveLength(1);
    if (edits[0].type !== "replaceTau") return;

    expect(edits[0].newTaus).toHaveLength(2);
    // "hello um" unblocked
    expect(edits[0].newTaus[0].isBlocked).toBeUndefined();
    // "world" blocked
    expect(edits[0].newTaus[1].isBlocked).toBe(true);
    expect(edits[0].newTaus[1].offset).toBe(1.5);
    expect(edits[0].newTaus[1].duration).toBe(1);
  });
});
