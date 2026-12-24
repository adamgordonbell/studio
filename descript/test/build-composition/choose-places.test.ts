/**
 * The one rule for which copy of its words a line means (lib/build/choose-places.ts), on copies written out
 * as times: one second of tape is one unit, and a line's copies are `[start, end]`.
 */
import { describe, expect, it } from "vitest";
import { choosePlaces, type Asked, type Copy } from "../../lib/build/choose-places.js";

type Line = Partial<Asked<Copy>> & { at: ([number, number] | Copy)[] };
const copy = (c: [number, number] | Copy): Copy => (Array.isArray(c) ? { ref: "tape", start: c[0], end: c[1] } : c);
const choose = (...lines: Line[]) => choosePlaces(lines.map(({ at, ...l }) => ({ who: "sam", ...l, copies: at.map(copy) })));
const starts = (...lines: Line[]) => choose(...lines).map((c) => c.place?.start);
const whys = (...lines: Line[]) => choose(...lines).map((c) => c.why);

describe("a line whose words are said in several places", () => {
  const FAR: [number, number] = [4000, 4001];

  it("is between the lines around it, after the one before it, or before the one after it", () => {
    const said: Line = { at: [[50, 51], [110, 111], FAR] };
    expect(starts({ at: [[100, 109]] }, said, { at: [[112, 120]] })).toEqual([100, 110, 112]);
    expect(starts({ at: [[100, 109]] }, said)).toEqual([100, 110]);
    expect(starts(said, { at: [[112, 120]] })).toEqual([110, 112]);
  });

  it("goes with the one it runs on from, though another copy has the smaller total to both sides", () => {
    // 1 s after the line before and 30 s before the next; or 12 and 18
    expect(starts({ at: [[100, 109]] }, { at: [[110, 111], [121, 123]] }, { at: [[141, 150]] })[1]).toBe(110);
  });

  it("follows on in a row of short lines, each in many places", () => {
    const yeah: Line = { at: [[10, 10.3], [201, 201.3], [900, 900.3]] }, right: Line = { at: [[11, 11.4], [202, 202.4], [2000, 2000.4]] };
    expect(starts({ at: [[190, 200]] }, yeah, right, { at: [[203, 210]] })).toEqual([190, 201, 202, 203]);
  });

  it("with nothing near is at the nearest on either side, and says so with the others", () => {
    const lines: Line[] = [{ at: [[1000, 1010]] }, { at: [[100, 101], [900, 901], [1500, 1501]] }];
    const [, c] = choose(...lines);
    expect([c.place?.start, c.why, c.others.map((o) => o.start)]).toEqual([900, "nothing-near", [100, 1500]]);
  });

  it("is told by the lines past one that is from elsewhere, and that one stays where it is said", () => {
    const lines: Line[] = [{ at: [[100, 109]] }, { at: [[3990, 3999]] }, { at: [[110, 111], FAR] }, { at: [[112, 120]] }];
    expect(starts(...lines)).toEqual([100, 3990, 110, 112]);
  });

  it("may be said under another speaker's line, not under its own speaker's", () => {
    const under = (who: string) => starts({ at: [[100, 120]] }, { who, at: [[110, 111], [160, 161]] })[1];
    expect([under("pat"), under("sam")]).toEqual([110, 160]);
  });
});

describe("why", () => {
  it("only, near, none", () => {
    expect(whys({ at: [[100, 109]] }, { at: [[110, 111], [500, 501]] }, { at: [] })).toEqual(["only", "near", "none"]);
  });
});

describe("a {@t}", () => {
  it("names the copy nearest it whatever the lines around say, and they go by it", () => {
    const lines: Line[] = [{ at: [[100, 109]] }, { at: [[110, 111], [900, 901]], pin: 890 }, { at: [[112, 113], [903, 904]] }];
    expect([starts(...lines), whys(...lines)[1]]).toEqual([[100, 900, 903], "pin"]);
  });

  it("near none of several copies is no answer: the nearest, said as a guess; the only copy needs none", () => {
    expect(choose({ at: [[100, 101], [900, 901]], pin: 600 })).toMatchObject([{ place: { start: 900 }, why: "nothing-near" }]);
    expect(choose({ at: [[100, 101]], pin: 600 })).toMatchObject([{ place: { start: 100 }, why: "only" }]);
  });
});

describe("a copy that is not word for word", () => {
  const loose = (start: number, more: Partial<Copy> = {}): Copy => ({ ref: "tape", start, end: start + 1, loose: true, ...more });

  it("is taken beside a neighbour before one word for word far off, and not the other way round", () => {
    expect(starts({ at: [[100, 109]] }, { at: [loose(110), copy([900, 901])] }, { at: [[112, 120]] })[1]).toBe(110);
    expect(starts({ at: [[100, 109]] }, { at: [loose(500), copy([900, 901])] })[1]).toBe(900);
  });

  it("of a line too short to be found by it counts beside a neighbour only", () => {
    const short = loose(110, { onlyNear: true });
    expect(choose({ at: [[100, 109]] }, { at: [short] })[1]).toMatchObject({ place: { start: 110 }, why: "near" });
    expect(choose({ at: [[400, 409]] }, { at: [short] })[1]).toEqual({ why: "none", others: [] });
  });
});

describe("the pieces of a ` ... ` line", () => {
  const w = (start: number, end: number, ref = "tape"): Copy => ({ ref, start, end });

  it("episode 122, 7:14: `... But` is the one said in a run with the piece after it, not the first after the piece before it", () => {
    const but: Line = { at: [w(1056.429, 1056.509), w(1076.989, 1077.13), w(1081.369, 1081.469)], follows: true };
    expect(starts({ at: [w(1024.585, 1035.785)] }, but, { at: [w(1081.51, 1082)], follows: true })[1]).toBe(1081.369);
  });

  it("short ... long ... short ... short: every short piece is beside the long one", () => {
    const lines: Line[] = [{ at: [w(10, 10.2), w(20, 20.2)] }, { at: [w(20.3, 21.5)] }, { at: [w(21.7, 21.85), w(40, 40.2)] }, { at: [w(5, 5.1), w(22.3, 22.4), w(41, 41.1)] }];
    expect(starts(...lines.map((l, i) => ({ ...l, follows: i > 0 })))).toEqual([20, 20.3, 21.7, 22.3]);
  });

  it("are in one recording, though another has a later piece nearer the line after", () => {
    const lines: Line[] = [{ at: [w(100, 109)] }, { at: [w(110, 112)] }, { at: [w(300, 301), w(50, 51, "read")], follows: true }, { at: [w(52, 60, "read")] }];
    expect(choose(...lines).map((c) => c.place?.ref)).toEqual(["tape", "tape", "tape", "read"]);
  });
});

describe("a line in two recordings", () => {
  const both = (start: number): Copy[] => [{ ref: "talk", start, end: start + 1 }, { ref: "read", start: start + 7, end: start + 8 }];

  it("is in the one the lines around it are in; a time in the other says nothing", () => {
    expect(choose({ at: [{ ref: "read", start: 100, end: 106 }] }, { at: both(100) })[1].place).toMatchObject({ ref: "read", start: 107 });
  });

  it("beside nothing goes on in the recording of the line before", () => {
    expect(choose({ at: [{ ref: "read", start: 900, end: 906 }] }, { at: both(100) })[1]).toMatchObject({ place: { ref: "read" }, why: "nothing-near" });
  });
});

describe("a line said again at once", () => {
  const TAKES: [number, number][] = [[110, 114], [118, 122], [126, 130]];
  const take = (more: Partial<Line> = {}): Line => ({ at: TAKES, words: 7, ...more });
  const starting = (c: ReturnType<typeof choose>[number]) => [c.place?.start, c.why, c.run?.map((t) => t.start)];

  it("between a line that runs into the first and one that the last runs into is a tie: the last plays", () => {
    expect(starting(choose({ at: [[100, 109]] }, take(), { at: [[131, 140]] })[1])).toEqual([126, "tie", [110, 118, 126]]);
  });

  it("is one too when only the first take is beside a line around it, and none when only the last is", () => {
    const far: [number, number] = [150, 160]; // 20 s after the last take
    expect(starting(choose({ at: [[100, 109]] }, take(), { at: [far] })[1])).toEqual([126, "tie", [110, 118, 126]]);
    expect(starting(choose({ at: [[80, 90]] }, take(), { at: [[131, 140]] })[1])).toEqual([126, "near", undefined]);
  });

  // two paragraphs of 125: the line before ends 1.4 s and 0.7 s before the first of two takes
  it.each([["Gwendolyn gets her up to speed", 2453.03, [[2454.32, 2457.5], [2461.54, 2464.79]], 2469.46], ["That's how the team earned its reputation", 2531.19, [[2531.9, 2533.9], [2536.28, 2538.14]], 2542.84]] as [string, number, [number, number][], number][])("%s: the last take, and a tie, whether the next line is 4.7 s after it or 30 s", (_, before, at, next) => {
    for (const start of [next, next + 25]) expect(starting(choose({ at: [[before - 10, before]] }, { at, words: 7 }, { at: [[start, start + 2]] })[1])).toEqual([at[1][0], "tie", at.map(([s]) => s)]);
  });

  it("is one when it is all there is, and when no line is near it", () => {
    expect(starting(choose(take())[0])).toEqual([126, "tie", [110, 118, 126]]);
    expect(starting(choose({ at: [[1000, 1010]] }, take())[1])).toEqual([126, "tie", [110, 118, 126]]);
  });

  it("goes no further than the line after it, or a take another line of the speaker has", () => {
    expect(starts({ at: [[100, 109]] }, take(), { at: [[115, 117]] })[1]).toBe(110);
    expect(starts(take(), take({ pin: 126 }))).toEqual([118, 126]);
  });

  it("with another copy far off is a guess all the same, at the last of its run", () => {
    expect(choose(take({ at: [...TAKES, [5000, 5004]] }))[0]).toMatchObject({ place: { start: 126 }, why: "nothing-near" });
  });

  it("is only asked of a line long enough to be a take", () => {
    expect(starting(choose({ at: [[100, 109]] }, take({ words: 2 }))[1])).toEqual([110, "near", undefined]);
  });
});
