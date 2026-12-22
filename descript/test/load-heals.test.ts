/** What a load may cut short in a word list (lib/load-heals.ts). */
import { describe, expect, it } from "vitest";
import { lateEnds, safeEnds } from "../lib/load-heals.js";
import { wordsInSpan } from "../lib/word-slice.js";

const w = (startTime: number, endTime: number) => ({ startTime, endTime });

describe("words that end too late", () => {
  it("at 2 s, and where the next word starts", () => {
    expect([...lateEnds([w(0, 1), w(1, 5), w(6, 7.5), w(7, 8)])]).toEqual([[1, 3], [2, 7]]);
  });
  it("a cut list has none left", () => {
    const list = [w(0.1, 9), w(9.3, 9.9), w(9.7, 14.7)];
    for (const [i, end] of lateEnds(list)) list[i].endTime = end;
    expect(lateEnds(list).size).toBe(0);
  });
});

describe("the ones it is safe to cut", () => {
  it("all, where no clip's edge is in the word", () => {
    expect([...safeEnds([w(0, 5), w(6, 7)], [{ start: 0, end: 7 }])]).toEqual([[0, 2]]);
  });
  it("not one that would fall to another clip", () => {
    const clips = [{ start: 0, end: 1.5 }, { start: 1.5, end: 10 }];
    expect([...safeEnds([w(0, 5), w(6, 9)], clips)]).toEqual([[1, 8]]);
  });
  it("no clip of a random list changes its words", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 300; n++) {
      let t = 0;
      const list = Array.from({ length: 12 }, () => { t += rnd() * 2; return w(t, t + 0.05 + rnd() * (rnd() < 0.3 ? 6 : 1)); });
      const spans = Array.from({ length: 6 }, () => { const start = rnd() * t; return { start, end: start + rnd() * 6 }; });
      const ends = safeEnds(list, spans);
      const cut = list.map((x, i) => ({ ...x, endTime: ends.get(i) ?? x.endTime }));
      for (const { start, end } of spans) expect(wordsInSpan(cut, start, end).map((x) => x.startTime)).toEqual(wordsInSpan(list, start, end).map((x) => x.startTime));
    }
  });
});
