/** filler-quiet.test.ts — a filler is free to mute where there is real quiet on both sides of it, whatever its tile's edge says (lib/filler-quiet.ts, tau-filler). */
import { describe, expect, it } from "vitest";
import { asTrack, type TrackT } from "../lib/clock-types.js";
import { mayBeKept, isUm } from "../lib/filler-keep.js";
import { quietAround } from "../lib/filler-quiet.js";
import { mutesLines, mutesOf } from "../lib/filler-mutes.js";
import type { HeardWord } from "../lib/plays.js";
import type { IdRow } from "../lib/problem-loop.js";
import type { WordTile } from "../lib/tiling.js";

const HZ = 100;
const SPEECH = 0.18, PAUSE = 0.0008, FLOOR = 0; // -15, -62 and no sound at all: a gated recording's own pause is not its floor
type Sound = [from: number, to: number, amp?: number];
const level = (...sounds: Sound[]) => {
  const rms = new Float64Array(10 * HZ).fill(FLOOR);
  for (const [a, b, amp = SPEECH] of sounds) rms.fill(amp, Math.round(a * HZ), Math.round(b * HZ));
  return { rms, hz: HZ };
};
const word = (w: string, start: number, end: number): WordTile<TrackT> => ({ kind: "word", w, start: asTrack(start), end: asTrack(end) });
const round = (q: ReturnType<typeof quietAround>) => (q.span ? [q.span.t0, q.span.t1].map((t) => Math.round(t * 100) / 100) : q.none);
/** "so" 1–1.5, "um" 2–2.3, "yes" from 2.6 */
const WORDS = [word("so", 1, 1.5), word("um", 2, 2.3), word("yes", 2.6, 3)];

describe("the quiet beside a filler", () => {
  it("is found where a pause is quiet to the ear and still well over a gated floor", () => {
    expect(round(quietAround(level([1, 1.5], [1.5, 2, PAUSE], [2, 2.3], [2.3, 2.6, PAUSE], [2.6, 3]), WORDS, 1, 1))).toEqual([1.99, 2.31]);
  });
  it("is found a little off the tile's edge, where the edge is the thing that is wrong", () => {
    const [from, to] = round(quietAround(level([1, 1.5], [1.93, 2.4], [2.6, 3]), WORDS, 1, 1)) as number[];
    expect(from).toBeCloseTo(1.92, 2);
    expect(to).toBeCloseTo(2.41, 2);
  });
  it("is not there when a word runs straight in, or out; nor is the quiet on the far side of that word", () => {
    const short = [word("but", 1.88, 2), word("um", 2, 2.3), word("yes", 2.6, 3)];
    expect(round(quietAround(level([1.88, 2.3], [2.6, 3]), short, 1, 1))).toBe("before");
    expect(quietAround(level([2, 2.42], [2.6, 3]), [WORDS[0], WORDS[1], word("it", 2.3, 2.42)], 1, 1).none).toBe("after");
    expect(round(quietAround(level([1, 3]), [word("so", 1, 2), WORDS[1], word("yes", 2.3, 3)], 1, 1))).toBe("both sides");
  });
  it("is not free where the next word is all but run in: there is somewhere to stop, for an ear to judge", () => {
    const abut = [WORDS[0], WORDS[1], word("apparently", 2.3, 2.42)];
    const beside = (gap: number) => quietAround(level([1, 1.5], [2, 2.29], [2.29 + gap, 2.6]), abut, 1, 1);
    expect([beside(0.03), beside(0.05), beside(0)]).toMatchObject([{ short: "after" }, { span: {} }, { span: {}, none: "after" }]);
    expect(beside(0.05)).not.toHaveProperty("short");
    const { span } = beside(0.05) as { span: { t1: number } };
    expect(span.t1).toBeLessThanOrEqual(2.3); // and never into "apparently"
  });
  it("before it alone is enough: the mute then ends at the dip before the next word, and takes none of it", () => {
    const run = [WORDS[0], WORDS[1], word("it", 2.3, 2.5), word("yes", 2.6, 3)], at = (...s: Sound[]) => quietAround(level([1, 1.5], ...s), run, 1, 1);
    expect([round(at([2, 2.29], [2.29, 2.3, 0.02], [2.3, 2.5])), round(at([2, 2.28], [2.28, 2.29, 0.02], [2.29, 2.5]))]).toEqual([[1.99, 2.3], [1.99, 2.29]].map((x) => x.map((t) => expect.closeTo(t, 1.5) as number)));
    const dipped = at([2, 2.28], [2.28, 2.29, 0.02], [2.29, 2.5]).span!;
    expect(dipped.t1).toBeCloseTo(2.285, 3); // not the tile's end, where "it" already sounds
    // tiles that overlap: never past where the next word starts
    expect(quietAround(level([1, 1.5], [2, 2.5]), [WORDS[0], WORDS[1], word("it", 2.285, 2.5)], 1, 1).span!.t1).toBeLessThanOrEqual(2.285);
    // a very brief quiet before it is no start
    expect(quietAround(level([1, 1.97], [2, 2.5]), [word("so", 1, 1.97), WORDS[1], word("it", 2.3, 2.5)], 1, 1)).toEqual({ none: "after", short: "before" });
  });
  it("is not one frame: the closure of a t or a k is that", () => {
    const sound = level([1, 1.98], [1.99, 2.3], [2.6, 3]);
    expect(round(quietAround(sound, [word("sort", 1, 2), WORDS[1], WORDS[2]], 1, 1))).toBe("before");
  });
  it("is judged against the speaker's own speech: a room louder than that is no quiet", () => {
    expect(round(quietAround(level([0, 10, 0.004], [1, 1.5], [2, 2.3], [2.6, 3]), WORDS, 1, 1))).toBe("both sides");
  });
});

const say = (...turns: [string, string][]): HeardWord[] => {
  let t = 0;
  return turns.flatMap(([speaker, text]) => text.split(" ").map((w): HeardWord => ({ text: w, key: w.toLowerCase().replace(/[^a-z0-9']/g, ""), speaker, clip: "c", start: (t += 0.5) - 0.5, end: t - 0.1 })));
};

describe("a like or a right that may be doing work", () => {
  const hint = (w: string, ...turns: [string, string][]) => { const said = say(...turns); return mayBeKept(said, said.findIndex((x) => x.key === w)); };
  it.each([
    ["They're like, no way", "like", /quoting/], ["he's like what", "like", /quoting/], ["and I was like oh", "like", /quoting/],
    ["there was like 30 years", "like", /about/], ["took like a hundred games", "like", /about/], ["it's like chess", "like", /comparison/],
    ["the thing is right now", "right", /itself/],
  ])("%s", (text, w, why) => expect(hint(w, ["ann", text])).toMatch(why));
  it("a right? the other speaker answers", () => {
    expect(hint("right", ["ann", "simple, right?"], ["bob", "Yeah"])).toMatch(/bob answers/);
    expect(hint("right", ["ann", "simple, right? So"], ["bob", "Yeah"])).toBeUndefined();
  });
  it("nothing to say of the rest", () => expect(hint("like", ["ann", "so, like, I built a thing"])).toBeUndefined());
  it("um and uh alone are of no meaning", () => expect(["Um,", "um uh", "like uh", "right?", "", undefined].map((t) => isUm(t))).toEqual([true, true, false, false, false, false]));
  it("nor is a hmm: it can be a reaction, or a quoted one", () => expect(["Hmm,", "mm", "mhm", "um hmm"].map((t) => isUm(t))).toEqual([false, false, false, false]));
});

describe("the list of fillers free to mute", () => {
  const words = say(["ann", "so um we like it like that hmm"]);
  const row = (id: string, k: number, text: string, more: object = {}) => ({ id, rule: "tau-filler", message: "", text, speaker: "ann", compTime: words[k].start, compTimeEnd: words[k].end, quiet: { t0: asTrack(0), t1: asTrack(1) }, ...more }) as unknown as IdRow;
  it("um and uh in one command, like in its sentence, and the rest with why not: a hmm too", () => {
    const m = mutesOf(words, [
      row("a", 1, "um"), row("a1", 1, "um", { noQuiet: "after" }), row("a2", 1, "um", { shortQuiet: "after" }), row("b", 3, "like"), row("c", 5, "like"), row("h", 7, "hmm"),
      row("d", 1, "um", { quiet: undefined, noQuiet: "before" }), row("e", 1, "um", { conf: "low", confWhy: "too short" }), row("f", 1, "um", { shortQuiet: "before" }), row("g", 6, "uh"),
    ]);
    expect([m.auto, m.judge].map((l) => l.map((x) => [x.id, x.quiet]))).toEqual([[["a", "both"], ["a1", "before"], ["a2", "before"]], [["b", "both"], ["c", "both"]]]);
    expect(m.unsafe.map((x) => [x.id, x.why])).toEqual([["h", expect.stringMatching(/an answer/)], ["d", expect.stringMatching(/no quiet before/)], ["e", expect.stringMatching(/in doubt \(too short\)/)], ["f", expect.stringMatching(/very short/)], ["g", expect.stringMatching(/no such word/)]]);
    const out = mutesLines(m, (ids) => `MUTE ${ids.join(" ")}`, "FROM FILE").join("\n");
    expect(out).toMatch(/^ {2}MUTE a a1 a2$/m);
    expect(out).toMatch(/so um we \[like\] it like that/);
    expect(out).toContain("FROM FILE");
  });
  it("a like joined to the word before is one to read, where its edge is near quiet; an um so joined is not offered, nor what has no quiet at all", () => {
    const like = (id: string, more: object) => row(id, 3, "like", { category: "near", quiet: undefined, ...more });
    const m = mutesOf(words, [
      like("a", { noQuiet: "before" }), like("b", { shortQuiet: "before", noQuiet: "after" }), like("c", { noQuiet: "both sides" }), like("d", { noQuiet: "before", category: "embedded" }),
      like("e", { noQuiet: "before", conf: "low" }), row("f", 1, "um", { category: "near", quiet: undefined, noQuiet: "before" }),
    ]);
    expect([m.auto, m.judge].map((l) => l.map((x) => [x.id, x.joined, x.quiet]))).toEqual([[], [["a", true, "after"], ["b", true, "after"]]]);
    expect(m.unsafe.map((x) => x.id)).toEqual(["c", "d", "e", "f"]);
  });
  it("one said under somebody else is not in the transcript of the two: it is shown where it is heard", () => {
    const under = row("u", 3, "right", { compTime: words[3].start + 0.1, otherTalking: true, speaker: "bob" }), m = mutesOf(words, [under, { ...under, id: "w", otherTalking: false }]);
    expect(m.judge.map((x) => [x.id, x.context])).toEqual([["u", "ann: so um we like bob: [right] ann: it like that hmm"]]);
    expect(m.unsafe.map((x) => x.why)).toEqual([expect.stringMatching(/no such word/)]);
  });
  it("each has enough around it to judge by, and who says it", () => {
    const long = say(["ann", `${"far ".repeat(30)}simple, right?`], ["bob", `Yeah ${"on ".repeat(20)}end`]);
    const [m] = mutesOf(long, [{ ...row("r", 1, "right"), ...{ compTime: long[31].start, compTimeEnd: long[31].end } as object }]).judge;
    expect(m.context).toBe(`ann: ${"far ".repeat(24)}simple, [right?] bob: Yeah ${"on ".repeat(14).trim()}`);
    expect(m).toMatchObject({ id: "r", speaker: "ann", text: "right", under: false, keep: expect.stringMatching(/bob answers/) as string });
  });
});
