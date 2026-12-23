import { asRef, type RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { resolvedAlignmentForTrack } from "../lib/active-words";
import { makeTau } from "../lib/doc-helpers";
import type { AlignmentWord, Tau } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number): AlignmentWord<RefT> {
  return { word: w, startTime: asRef(start), endTime: asRef(end) };
}

function audioTau(text: string, offset: number, duration: number): Tau {
  return makeTau({ text, mediaRefId: "ref-1", offset: asRef(offset), duration });
}

function spacerTau(duration: number): Tau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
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
