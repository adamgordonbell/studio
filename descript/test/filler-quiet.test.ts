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
const round = (q: ReturnType<typeof quietAround>) => ("span" in q ? [q.span.t0, q.span.t1].map((t) => Math.round(t * 100) / 100) : q.none);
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
    expect(round(quietAround(level([2, 2.42], [2.6, 3]), [WORDS[0], WORDS[1], word("it", 2.3, 2.42)], 1, 1))).toBe("after");
    expect(round(quietAround(level([1, 3]), [word("so", 1, 2), WORDS[1], word("yes", 2.3, 3)], 1, 1))).toBe("both sides");
  });
  it("is not free where the next word is all but run in: there is somewhere to stop, for an ear to judge", () => {
    const abut = [WORDS[0], WORDS[1], word("apparently", 2.3, 2.42)];
    const beside = (gap: number) => quietAround(level([1, 1.5], [2, 2.29], [2.29 + gap, 2.6]), abut, 1, 1);
    expect([beside(0.03), beside(0.05), beside(0)]).toMatchObject([{ short: "after" }, { span: {} }, { none: "after" }]);
    expect(beside(0.05)).not.toHaveProperty("short");
    const { span } = beside(0.05) as { span: { t1: number } };
    expect(span.t1).toBeLessThanOrEqual(2.3); // and never into "apparently"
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
});

describe("the list of fillers free to mute", () => {
  const words = say(["ann", "so um we like it like that"]);
  const row = (id: string, k: number, text: string, more: object = {}) => ({ id, rule: "tau-filler", message: "", text, speaker: "ann", compTime: words[k].start, compTimeEnd: words[k].end, quiet: { t0: asTrack(0), t1: asTrack(1) }, ...more }) as unknown as IdRow;
  it("puts um and uh in one command, and like in its sentence, outside it", () => {
    const m = mutesOf(words, [row("a", 1, "um"), row("b", 3, "like"), row("c", 5, "like"), row("d", 1, "um", { quiet: undefined, noQuiet: "after" }), row("e", 1, "um", { conf: "low" }), row("f", 1, "um", { shortQuiet: "after" })]);
    expect([m.batch, m.read, m.short, m.doubtful].map((l) => l.map((x) => x.id))).toEqual([["a"], ["b", "c"], ["f"], ["e"]]);
    const out = mutesLines(m, (ids) => `MUTE ${ids.join(" ")}`).join("\n");
    expect(out).toMatch(/^ {2}MUTE a$/m);
    expect(out).toMatch(/so um we \[like\] it like that/);
  });
});
