/** filler-density.test.ts — how thick each speaker's fillers are, what would thin the worst of it, and the past episodes it is held against. */
import { describe, expect, it } from "vitest";
import { makeBaseline, transcriptWords, usualFor } from "../lib/filler-baseline.js";
import { castOf, isFiller, ratesOf, spreadOf, thickStretches, type Candidate, type Spoken } from "../lib/filler-density.js";

/** `every` s a word; `said` at the times given, "word" at the rest. */
const talk = (speaker: string, seconds: number, said: Record<number, string>): Spoken[] =>
  Array.from({ length: seconds * 2 }, (_, i) => ({ speaker, w: said[i / 2] ?? "word", t: i / 2, d: 0.4 }));
const both = (...each: Spoken[][]) => each.flat().sort((a, b) => a.t - b.t);
const could = (id: string, from: number, text = "um", speaker = "ann"): Candidate => ({ id, speaker, text, from, to: from + 0.4 });

/** One filler every 15 s, but none from 90 to 120. */
const LIGHT = Object.fromEntries(Array.from({ length: 20 }, (_, k) => k * 15 + 3).filter((t) => t < 90 || t > 120).map((t) => [t, "like"]));
/** Ann says so, and eight between 100 and 107. */
const ANN = talk("ann", 300, { ...LIGHT, 100: "um", 101: "like,", 102: "Um", 103: "right?", 104: "like", 105: "uh", 106: "like", 107: "like" });

describe("a speaker's rate", () => {
  it("counts um, uh, like and right however they are written, and each speaker alone", () => {
    expect(["Um,", "uhh", "Like", "right?", "alright", "likes", "hmm"].map((w) => isFiller(w))).toEqual([true, true, true, true, false, false, false]);
    expect(isFiller("um", "like right")).toBe(false);
    const rates = ratesOf(both(talk("ann", 60, { 10: "um", 12: "um" }), talk("bob", 60, { 11: "um" })));
    expect([...rates].map(([s, r]) => [s, r.words, r.fillers, r.windows])).toEqual([["ann", 120, 2, [2, 2]], ["bob", 120, 1, [1]]]);
    expect(rates.get("ann")?.minutes).toBeCloseTo(1, 1);
  });
  it("an episode is of the people who talk in it, not of its narrator or a voice heard once", () => {
    expect(castOf(both(talk("ann", 60, {}), talk("bob", 20, {}), talk("cy", 2, {}), talk("ann narration", 90, {})))).toBe("ann, bob");
  });
});

describe("thick stretches", () => {
  it("one is where a speaker goes far over their own normal; what goes is counted again until it is back", () => {
    const [s, ...rest] = thickStretches(ANN, [could("l", 101, "like"), could("a", 100), could("b", 102), could("c", 105, "uh"), could("far", 200)]);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ speaker: "ann", count: 8, normal: 1 });
    expect(s.suggested.map((c) => c.id).sort()).toEqual(["a", "b", "c", "l"]); // every one there is: still over
    expect(s.suggested.at(-1)?.id).toBe("l"); // an um or uh goes before a like
    expect(s.left).toBe(4);
  });
  it("takes no more than it needs", () => {
    const all = [100, 101, 102, 103, 104, 105, 106, 107].map((t) => could(`t${t}`, t, "um"));
    const [s] = thickStretches(ANN, all);
    expect(s.left).toBe(s.normal);
    expect(s.suggested).toHaveLength(s.count - s.normal);
  });
  it("two people together are not one thick stretch, and one's fillers are not the other's to lose", () => {
    const three = { ...LIGHT, 100: "um", 102: "um", 104: "um" };
    expect(thickStretches(both(talk("ann", 300, three), talk("bob", 300, three)), [])).toEqual([]);
    expect(thickStretches(ANN, [could("x", 100, "um", "bob")])[0].suggested).toEqual([]);
  });
});

describe("the baseline", () => {
  const from = (name: string, words: Parameters<typeof makeBaseline>[0][number]["words"]) => ({ source: { name, file: name }, words });
  const many = (each: Record<number, string>) => talk("ann", 400, each);
  it("reads a transcript's speakers, whichever way they are marked, and not a colon in a sentence", () => {
    expect(transcriptWords("## Title\n**Ann:** Hi there.<!--(00:01)-->\n\nSo picture this: like\n\n> Bob: right").map((w) => `${w.speaker} ${w.w}`)).toEqual(["ann Hi", "ann there.", "ann So", "ann picture", "ann this:", "ann like", "bob right"]);
  });
  it("keeps apart who was talking, and transcripts from compositions: ums are cleaned out of a transcript", () => {
    const text = transcriptWords(`**Ann:** ${"um like word word ".repeat(200)}`);
    const b = makeBaseline([from("1", many({ 1: "um", 50: "like" })), from("2", many({ 1: "um", 2: "um", 3: "um" })), from("3", text), from("4", both(many({}), talk("bob", 400, {})))], "2026-01-01");
    expect(b.usual.map((u) => [u.cast, u.counted, u.speakers.ann.episodes])).toEqual([["ann", "um uh like right", 2], ["ann", "like right", 1], ["ann, bob", "um uh like right", 1]]);
    expect(b.usual[1].speakers.ann).toEqual({ episodes: 1, words: 800, per100: 25 });
    expect(usualFor(b, "ann", "ann")).toMatchObject({ words: 1600, window: { median: 1, max: 3 } });
    expect(usualFor(b, "ann", "ann, cy")).toBeUndefined();
  });
  it("leaves out someone who hardly speaks", () => {
    expect(makeBaseline([from("1", both(many({}), talk("bob", 90, {})))], "x").episodes[0].speakers).not.toHaveProperty("bob");
  });
  it("a spread of no windows is none", () => expect(spreadOf([])).toEqual({ median: 0, p90: 0, max: 0 }));
});
