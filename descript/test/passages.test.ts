/** The passages of a match: reading all of them, and moving the first. */
import { describe, expect, it } from "vitest";
import { asAudioTime as t, asConfidence, matchEnd, passagesOf, withFirstPassage, type MatchResult, type Passage } from "../lib/types.js";

const p = (startTime: number, endTime: number): Passage => ({ startTime: t(startTime), endTime: t(endTime) });
const match = (first: Passage, llmSegments?: Passage[]): MatchResult => ({
  ...first,
  confidence: asConfidence(1),
  ...(llmSegments && { llmSegments }),
});

describe("passagesOf", () => {
  it("is the match's own span when there is no passage list", () => {
    expect(passagesOf(match(p(1, 2)))).toEqual([p(1, 2)]);
  });
  it("is the one passage of a single-passage LLM match", () => {
    expect(passagesOf(match(p(1, 2), [p(1, 2)]))).toEqual([p(1, 2)]);
  });
  it("is every passage, in order, when there are several", () => {
    expect(passagesOf(match(p(1, 2), [p(1, 2), p(5, 6)]))).toEqual([p(1, 2), p(5, 6)]);
  });
});

describe("matchEnd", () => {
  it("is the match's own end when it covers one passage", () => {
    expect(matchEnd(match(p(1, 2)))).toBe(2);
  });
  it("is the last passage's end, and the longest-running one's when they overlap", () => {
    expect(matchEnd(match(p(1, 2), [p(1, 2), p(5, 6)]))).toBe(6);
    expect(matchEnd(match(p(1, 9), [p(1, 9), p(5, 6)]))).toBe(9);
  });
});

describe("withFirstPassage", () => {
  it("adds no passage list to a match without one", () => {
    const m = withFirstPassage(match(p(1, 2)), { startTime: t(1.5) });
    expect(m).toEqual(match(p(1.5, 2)));
    expect(m.llmSegments).toBeUndefined();
  });
  it("moves the span and the first passage together, and leaves the rest", () => {
    const m = withFirstPassage(match(p(1, 2), [p(1, 2), p(5, 6)]), { startTime: t(1.5) });
    expect(m).toEqual(match(p(1.5, 2), [p(1.5, 2), p(5, 6)]));
  });
  it("moves both ends of a single passage", () => {
    const m = withFirstPassage(match(p(1, 2), [p(1, 2)]), { startTime: t(3), endTime: t(4) });
    expect(m).toEqual(match(p(3, 4), [p(3, 4)]));
  });
  it("leaves the match it was given alone", () => {
    const before = match(p(1, 2), [p(1, 2)]);
    withFirstPassage(before, { startTime: t(1.5) });
    expect(before).toEqual(match(p(1, 2), [p(1, 2)]));
  });
});
