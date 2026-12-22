/** Times typed at the command line: one parser, whichever command takes them. */
import { describe, expect, it } from "vitest";
import { parseRange, rangeFrames } from "../cli/export-wav.js";
import { parseAt } from "../cli/questions.js";
import { asSeq } from "../lib/clock-types.js";
import { parseTo } from "../lib/edit-points.js";
import { parseBedsPlan } from "../lib/music-beds.js";
import { parseDurationMs } from "../lib/seams.js";
import { parseSpan, parseTime, readTime } from "../lib/utils.js";

describe("parseTime", () => {
  it.each([["77.2", 77.2], ["754", 754], ["1:17.2", 77.2], ["75:00", 4500], ["1:17:02", 4622], ["1:17:02.5", 4622.5], [" 0:05 ", 5]])("%s is %d s", (typed, s) => {
    expect(parseTime(typed, asSeq)).toBeCloseTo(s, 9);
  });
  it.each(["", "abc", "1m2s", "-5", "1:75", "1:60:00", "1:2:3:4", "1:", ":30", "1.5:00"])("%j is not a time", (typed) => {
    expect(() => parseTime(typed)).toThrow(/not a time: .*h:mm:ss/);
  });
});

it("a stretch runs from one time to a later one", () => {
  expect(parseSpan("373.79-374.58")).toEqual([373.79, 374.58]);
  expect(parseSpan("1:06:13.79-1:06:14.58")).toEqual([3973.79, 3974.58]);
  expect(() => parseSpan("5")).toThrow(/s0-s1/);
  for (const back of ["5-5", "6-5"]) expect(() => parseSpan(back)).toThrow(/s1 > s0/);
});

it.each<[string, (t: string) => unknown, unknown]>([
  ["export-wav --range", (t) => parseRange(`${t}-1:02:04`), [3723, 3724]],
  ["seams --from", parseDurationMs, 3_723_000],
  ["a beds plan's at", (t) => parseBedsPlan({ assets: { a: "/a.wav" }, beds: [{ at: t, gapBefore: 1, clips: [] }] }).beds[0].at, "1:02:03"],
  ["edge --to", (t) => parseTo(t, 0), 3723],
  ["questions --at", (t) => parseAt(`host@${t}-1:02:04=x`), { track: "host", start: 3723, end: 3724, text: "x" }],
])("%s takes h:mm:ss", (_, take, means) => {
  expect(take("1:02:03")).toEqual(means);
});

it("a page's go-to box takes the same times, and null for a typo", () => {
  expect(["1:02:03", "79:09.47", "4749.469", "1:75", "45:3x", ""].map(readTime)).toEqual([3723, 4749.47, 4749.469, null, null, null]);
});

it("rangeFrames: the frames --range asks for, up to the composition's end; none is refused", () => {
  const total = 10 * 48_000;
  expect(rangeFrames(undefined, total)).toEqual([0, total]);
  expect(rangeFrames([1, 2], total)).toEqual([48_000, 96_000]);
  expect(rangeFrames([9, 20], total)).toEqual([9 * 48_000, total]);
  for (const from of [10, 11]) expect(() => rangeFrames([from, 20], total)).toThrow(`--range: starts at ${from} s, and the composition is 10.000 s long`);
});
