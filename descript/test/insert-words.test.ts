import { describe, it, expect } from "vitest";
import { withInsertedWords } from "../lib/insert-words.js";

const sp = { speakerId: "s1", confidence: 1 };
const w = (bare: string, startTime: number, endTime: number, trailing = " ") => ({ bare, formatted: bare, startTime, endTime, speaker: sp, trailing }) as never;

describe("withInsertedWords", () => {
  const track = [w("hello", 1, 1.4), w("there", 1.5, 1.9, "\n"), w("friend", 6, 6.5)];

  it("puts a missed word in the gap, by time, with the nearest word's speaker", () => {
    const r = withInsertedWords(track, [{ word: "Three", start: 3, end: 3.2 }, { word: "days.", start: 3.2, end: 3.6 }]);
    expect(r.refused).toEqual([]);
    expect(r.words.map((x) => x.bare)).toEqual(["hello", "there", "Three", "days", "friend"]);
    expect(r.words[3].formatted).toBe("days.");
    expect(r.words[2].speaker).toEqual(sp);
    // the words already there are untouched, break included
    expect(r.words[1].trailing).toBe("\n");
  });

  it("trims a word to the room its neighbours leave", () => {
    const r = withInsertedWords(track, [{ word: "oh", start: 5.7, end: 6.2 }]);
    expect(r.placed[0].word.startTime).toBe(5.7);
    expect(r.placed[0].word.endTime).toBe(6);
  });

  it("refuses a word with no room rather than laying it over another", () => {
    const r = withInsertedWords(track, [{ word: "no", start: 1.41, end: 1.49 }, { word: "x", start: 1.1, end: 1.3 }]);
    expect(r.words.length).toBe(track.length + 1);
    expect(r.refused.length).toBe(1);
    expect(r.refused[0].why).toContain("no room");
  });
});
