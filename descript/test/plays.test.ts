/** plays.test.ts — what plays between two times, and the one place a quote is said (lib/plays.ts). */
import { describe, expect, it } from "vitest";
import { asRef } from "../lib/clock-types.js";
import type { Tau } from "../lib/types.js";
import { heardIn, placeOf, playsBetween, type Heard } from "../lib/plays.js";
import { audioTaus, findComp } from "../lib/comp-edits.js";
import { clipName } from "../lib/clip-name.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { sliceEdit } from "./ui-edit-slice.js";

const word = (text: string, start: number, clip = "c1", speaker = "Don") => ({ text, key: text.toLowerCase().replace(/\W/g, ""), speaker, clip, start, end: start + 0.4 });
const heard: Heard = {
  clips: [{ tau: { id: "c1" } as Tau, start: 0, end: 4, source: [asRef(100), asRef(104)] }, { tau: { id: "c2" } as Tau, start: 4, end: 6, source: [asRef(200), asRef(202)] }],
  words: [word("So,", 0), word("the", 0.5), word("first", 1), word("Right.", 1.5, "c1", "Adam"), word("the", 3.7), word("second", 4, "c2")],
};

describe("plays", () => {
  it("each clip with its words, by speaker; a word the range starts in is whole", () => {
    expect(playsBetween(heard, 0.7, 4.2)).toEqual([
      "c1  0:00.00–0:04.00  source 1:40.00–1:44.00", "  0:00.50  Don: the first", "  0:01.50  Adam: Right.", "  0:03.70  Don: the",
      "c2  0:04.00–0:06.00  source 3:20.00–3:22.00", "  0:04.00  Don: second",
    ]);
  });
  it("a quote is found whatever its punctuation, over a cut too", () => {
    expect(placeOf(heard, "so the FIRST")).toEqual({ start: 0, end: 1.4 });
    expect(placeOf(heard, "the second")).toEqual({ start: 3.7, end: 4.4 });
  });
  it("said twice: refused with each place, unless a range or more words say which; not said: refused", () => {
    expect(() => placeOf(heard, "the")).toThrow(/played 2 times[\s\S]*0:00\.50 {2}So, \[the\] first Right\.[\s\S]*0:03\.70/);
    expect(placeOf(heard, "the", 2)).toMatchObject({ start: 3.7 });
    expect(() => placeOf(heard, "third")).toThrow(/not played there/);
  });
  it("on a project: every heard clip, at the time it is heard, and no word past its clip", () => {
    const h = heardIn(sliceEdit(), COMP);
    expect(h.clips.length).toBeGreaterThan(3);
    expect(h.words.every((w) => h.clips.some((c) => c.tau.id === w.clip && w.start >= c.start - 0.01 && w.end <= c.end + 0.01))).toBe(true);
    const [first] = audioTaus(findComp(sliceEdit(), COMP));
    expect(playsBetween(h, 0, 0.5)[0]).toContain(clipName(first.id));
  });
});
