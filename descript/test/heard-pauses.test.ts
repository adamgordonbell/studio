/** The pauses by level (lib/audio/heard-pauses.ts): the same ones however loud the file, and with a room left in or not. */
import { describe, expect, it } from "vitest";
import { heardPauses } from "../lib/audio/heard-pauses.js";
import { asRef } from "../lib/clock-types.js";
import { makeTau } from "../lib/doc-helpers.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

const HZ = 100;
/** 30 s of voice with a pause from 10 to 11, room at `room` dB in it, and one sound of `blip` s in the middle of that. */
function pauses(voice: number, room: number, blip = 0): string[] {
  const r = mulberry32(2);
  const db = (t: number) => (t < 10 || t >= 11 ? voice - 4 + r() * 4 : t >= 10.5 && t < 10.5 + blip ? voice - 15 : room);
  const rms = Float64Array.from({ length: 30 * HZ }, (_, i) => 10 ** (db((i + 0.5) / HZ) / 20));
  return heardPauses([makeTau({ text: "a", mediaRefId: "rec", offset: asRef(0), duration: 30 })], new Map([["rec", { rms, hz: HZ }]]), new Map()).map((p) => p.duration.toFixed(2));
}

describe("the pauses of a composition", () => {
  it("is one pause in a room you can hear, in a gated track, and in either 15 dB down", () => {
    for (const [voice, room] of [[-12, -46], [-12, -120], [-27, -61]]) expect(pauses(voice, room)).toEqual(["1.00"]);
  });
  it("a short sound does not end one, a longer one does", () => {
    expect(pauses(-12, -46, 0.08)).toEqual(["1.00"]);
    expect(pauses(-12, -46, 0.2)).toHaveLength(2);
  });
});
