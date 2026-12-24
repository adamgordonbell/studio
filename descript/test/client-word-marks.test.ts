/**
 * client-word-marks.test.ts — every word of a lane is drawn as text, as a tick, or in a count.
 */
import { describe, it, expect } from "vitest";
import { CELL_W, markHover, markWords, TICK_W, wordsOf, type WordMark } from "../client/word-marks.js";
import type { LaneWord, LaneWordState } from "../lib/fst/lane-words.js";

type Spot = [x: number, width: number];
const mark = (spots: Spot[], texts = true) => markWords(spots, ([x]) => x, texts ? ([, w]) => w : null);
const kinds = (ms: WordMark<Spot>[]) => ms.map((m) => (m.kind === "many" ? `+${m.words.length}@${m.x}` : `${m.kind}@${m.x}`));

describe("markWords", () => {
  it("is the text where it fits, and a tick where it would run into the one before", () => {
    expect(kinds(mark([[0, 40], [20, 10], [60, 10]]))).toEqual(["text@0", "tick@20", "text@60"]);
  });
  it("counts words whose ticks would touch, with all that start inside the cell", () => {
    expect(kinds(mark([[0, 200], [10, 9], [14, 9], [50, 9], [10 + CELL_W, 9]]))).toEqual(["text@0", "+3@10", `tick@${10 + CELL_W}`]);
  });
  it("keeps ticks apart that do not touch", () => {
    expect(kinds(mark([[0, 200], [10, 9], [10 + TICK_W + 2, 9]]))).toEqual(["text@0", "tick@10", `tick@${10 + TICK_W + 2}`]);
  });
  it("has no text when the lane is too far out to read one", () => {
    expect(kinds(mark([[0, 1], [100, 1], [103, 1]], false))).toEqual(["tick@0", "+2@100"]);
  });
  it("counts words that start at one instant", () => {
    expect(kinds(mark([[5, 30], [5, 30], [5, 30]]))).toEqual(["text@5", "+2@5"]);
  });

  it.each([0.5, 3, 10, 64, 240, 2000])("leaves no word out, and lets no two low marks overlap, at %d px/s", (pxps) => {
    let seed = 7, t = 0;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const spots = Array.from({ length: 3000 }, (): Spot => [(t += next() ** 3) * pxps, 10 + next() * 80]);
    for (const texts of [true, false]) {
      const marks = mark(spots, texts);
      const seen = marks.flatMap((m) => wordsOf(m));
      expect(seen.length).toBe(spots.length);
      expect(new Set(seen)).toEqual(new Set(spots));
      const low = marks.filter((m) => m.kind !== "text");
      expect(low.every((m, i) => i === 0 || m.x >= low[i - 1].x + low[i - 1].w)).toBe(true);
    }
  });
});

describe("markHover", () => {
  const word = (w: string, t: number, state: LaneWordState = "played"): LaneWord => ({ w, t, e: t + 0.1, k: 0, state });
  it("names a word and what became of it", () => {
    expect(markHover({ kind: "tick", x: 0, w: 6, word: word("yeah", 61.5, "dominated") })).toBe("“yeah” 1:01.50\n▯ on this track, not in the sequence: another track was kept there");
  });
  it("lists a count's words by state, the unheard first", () => {
    const words = [word("so", 1), word("it's", 2, "silenced"), word("like", 3, "silenced"), word("that", 4)];
    expect(markHover({ kind: "many", x: 0, w: 42, words }).split("\n")).toEqual([
      "4 words, 0:01.00–0:04.00", "✕ 2 under a silence: this track does not play it", "   it's like", "▮ 2 in the sequence", "   so that",
    ]);
  });
  it("says how many it does not list", () => {
    expect(markHover({ kind: "many", x: 0, w: 42, words: Array.from({ length: 50 }, (_, i) => word("a", i)) })).toMatch(/ … and 10 more \(zoom in\)$/);
  });
});
