import { describe, it, expect } from "vitest";
import { repairDegenerateTimings } from "../lib/clean-into-descript.js";
import type { FormattedWord } from "../lib/types.js";

function fw(formatted: string, start: number, end: number): FormattedWord {
  return { formatted, bare: formatted.toLowerCase(), trailing: " ", startTime: start, endTime: end };
}

describe("repairDegenerateTimings", () => {
  it("re-spreads a packed run across the neighbor window", () => {
    // the ep123 money site in miniature: 4 words in 0.10s after a 2.5s quiet window
    const words = [
      fw("oh", 100.0, 100.4),
      fw("and", 103.0, 103.03),
      fw("that's", 103.03, 103.06),
      fw("the", 103.06, 103.08),
      fw("time", 103.08, 103.1),
      fw("we", 103.2, 103.35),
    ];
    const { words: out, repairs } = repairDegenerateTimings(words);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].count).toBe(4);
    // spread starts just after "oh" and ends just before "we"
    expect(out[1].startTime).toBeCloseTo(100.42, 2);
    expect(out[4].endTime).toBeCloseTo(103.18, 2);
    // monotone, non-degenerate
    for (let i = 1; i <= 4; i++) {
      expect(out[i].endTime).toBeGreaterThan(out[i].startTime + 0.05);
      if (i > 1) expect(out[i].startTime).toBeCloseTo(out[i - 1].endTime, 6);
    }
    // neighbors untouched
    expect(out[0]).toEqual(words[0]);
    expect(out[5]).toEqual(words[5]);
  });

  it("leaves normal speech and short pairs alone", () => {
    const words = [
      fw("a", 1.0, 1.04), // two adjacent clipped words — legit
      fw("b", 1.04, 1.09),
      fw("normal", 1.1, 1.4),
      fw("speech", 1.45, 1.8),
    ];
    const { words: out, repairs } = repairDegenerateTimings(words);
    expect(repairs).toHaveLength(0);
    expect(out).toEqual(words);
  });

  it("skips a run whose neighbor window is no roomier than its span", () => {
    const words = [
      fw("x", 1.0, 1.3),
      fw("a", 1.3, 1.33),
      fw("b", 1.33, 1.36),
      fw("c", 1.36, 1.39),
      fw("y", 1.39, 1.7),
    ];
    const { repairs } = repairDegenerateTimings(words);
    expect(repairs).toHaveLength(0);
  });

  it("handles a run at the tail (no next neighbor) by keeping its span", () => {
    const words = [fw("ok", 1.0, 1.3), fw("a", 5.0, 5.02), fw("b", 5.02, 5.04), fw("c", 5.04, 5.06)];
    const { words: out, repairs } = repairDegenerateTimings(words);
    // end stays at the packed end; start widens back only to the capped span (3 × 0.8s)
    expect(repairs).toHaveLength(1);
    expect(out[1].startTime).toBeCloseTo(2.66, 2);
    expect(out[3].endTime).toBeCloseTo(5.06, 2);
  });
});

describe("repairDegenerateTimings — spread cap", () => {
  it("caps a huge neighbor window at MAX_SPREAD_SECONDS_PER_WORD, centered on the packed span", () => {
    // 3 words packed at t=60 inside a 80s silent window
    const words = [
      { formatted: "prev", bare: "prev", trailing: " ", startTime: 10.0, endTime: 10.3 },
      { formatted: "kind", bare: "kind", trailing: " ", startTime: 60.0, endTime: 60.01 },
      { formatted: "of", bare: "of", trailing: " ", startTime: 60.01, endTime: 60.02 },
      { formatted: "like", bare: "like", trailing: " ", startTime: 60.02, endTime: 60.03 },
      { formatted: "next", bare: "next", trailing: " ", startTime: 90.0, endTime: 90.4 },
    ];
    const { words: out, repairs } = repairDegenerateTimings(words);
    expect(repairs).toHaveLength(1);
    const span = out[3].endTime - out[1].startTime;
    expect(span).toBeCloseTo(2.4, 5); // 3 * 0.8
    // stays centered near the packed location, not smeared to a window edge
    expect(out[1].startTime).toBeGreaterThan(58);
    expect(out[3].endTime).toBeLessThan(62);
  });
});

describe("repairDegenerateTimings — occupied constraint", () => {
  const fw2 = (formatted: string, start: number, end: number) =>
    ({ formatted, bare: formatted.toLowerCase(), trailing: " ", startTime: start, endTime: end });
  it("never spreads across the other speaker's words", () => {
    // packed run at 106, other speaker talks 100-105.5 — spread stays right of the wall
    const words = [fw2("prev", 90.0, 90.3), fw2("a", 106.0, 106.01), fw2("b", 106.01, 106.02), fw2("c", 106.02, 106.03), fw2("next", 106.8, 107.1)];
    const occupied = [{ start: 100.0, end: 105.5 }];
    const { words: out, repairs } = repairDegenerateTimings(words, occupied);
    expect(repairs).toHaveLength(1);
    expect(out[1].startTime).toBeGreaterThanOrEqual(105.5);
    expect(out[3].endTime).toBeLessThanOrEqual(106.78);
  });
  it("leaves a true-crosstalk packing (packed span on occupied time) untouched", () => {
    const words = [fw2("prev", 90.0, 90.3), fw2("a", 100.0, 100.01), fw2("b", 100.01, 100.02), fw2("c", 100.02, 100.03), fw2("next", 106.8, 107.1)];
    const occupied = [{ start: 99.0, end: 101.0 }];
    const { words: out, repairs } = repairDegenerateTimings(words, occupied);
    expect(repairs).toHaveLength(0);
    expect(out).toEqual(words);
  });
});
