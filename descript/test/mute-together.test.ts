/** mute-together.test.ts — of several mutes, those that would take a word no one asked to lose (lib/mute-together.ts). */
import { expect, it } from "vitest";
import { asTrack } from "../lib/clock-types.js";
import { muteTogether, type MuteWanted, type TrackSaid } from "../lib/mute-together.js";

const word = (formatted: string, a: number, b: number): TrackSaid => ({ formatted, startTime: asTrack(a), endTime: asTrack(b) });
const HOST = [word("So,", 0, 0.9), word("um,", 1, 1.4), word("apples", 1.5, 2.1), word("uh", 2.2, 2.5), word("fell.", 3, 3.5)];
const mute = (text: string, a: number, b: number, speaker = "host"): MuteWanted => ({ speaker, text, t0: asTrack(a), t1: asTrack(b) });
const judged = (...m: MuteWanted[]) => {
  const { go, not } = muteTogether((s) => (s === "host" ? HOST : []), m);
  return [go.map((x) => x.text), not.map((x) => [x.mute.text, x.takes])];
};

it("a mute takes its own word and no other", () => {
  expect(judged(mute("um", 0.95, 1.45), mute("uh", 2.15, 2.6))).toEqual([["um", "uh"], []]);
  expect(judged(mute("um", 0.95, 2), mute("uh", 2.15, 2.6))).toEqual([["uh"], [["um", ["apples"]]]]);
});
it("two that take a word between them: the later one asked for is left out, whichever comes first in time", () => {
  const um = mute("um", 0.95, 1.75), uh = mute("uh", 1.85, 2.6);
  expect([judged(um), judged(uh)]).toEqual([[["um"], []], [["uh"], []]]);
  expect(judged(um, uh)).toEqual([["um"], [["uh", ["apples"]]]]);
  expect(judged(uh, um)).toEqual([["uh"], [["um", ["apples"]]]]);
});
it("one speaker's mutes do not count against another's words", () => {
  expect(judged(mute("um", 0.95, 1.75, "guest"), mute("uh", 1.85, 2.6))).toEqual([["um", "uh"], []]);
});
