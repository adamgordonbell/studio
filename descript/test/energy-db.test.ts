import { describe, expect, it } from "vitest";
import { LOUD_DB, QUIET_DB, levelShift, loudDb, quietDb } from "../lib/energy-db.js";
import { NOTCH_GAIN_DB, NOTCH_LOUD_DB, clearsNotch, gateOn } from "../lib/notch-gate.js";

const amp = (db: number): number => 10 ** (db / 20);
/** A minute of one voice at `voice` dB: talk, bleed of the other speaker 25 dB under it, and quiet. */
const track = (voice: number, by = 0): { rms: Float64Array } => {
  return { rms: Float64Array.from({ length: 6000 }, (_, i) => amp(by + (i % 300 < 120 ? voice - 3 + ((i * 3) % 7) : i % 300 < 200 ? voice - 25 : -70))) };
};

describe("what is loud and what is quiet goes with the track's voice", () => {
  it("a track at the normal level has the levels as they were set", () => {
    for (const v of [-16.2, -17, -17.6]) expect([loudDb(track(v)), quietDb(track(v))]).toEqual([LOUD_DB, QUIET_DB]);
  });
  it("the same recording at another level has them moved by as much, so the same cuts are found", () => {
    const at = track(-16.5);
    for (const by of [-15, 8]) {
      const moved = track(-16.5, by);
      expect(loudDb(moved) - loudDb(at)).toBeCloseTo(by, 0);
      expect(quietDb(moved) - quietDb(at)).toBeCloseTo(by, 0);
    }
  });
  it("too little voice to say, or none: the levels as they were set, and never far from them", () => {
    expect(levelShift({ rms: new Float64Array(6000) })).toBe(0);
    expect(levelShift({ rms: Float64Array.from({ length: 500 }, () => amp(-35)) })).toBe(0);
    expect(levelShift({ rms: Float64Array.from({ length: 6000 }, () => amp(-90)) })).toBe(-20);
  });
  it("the notch gate moves with them: the lint and the build still agree", () => {
    const quiet = track(-31.5), p = { loudDb: NOTCH_LOUD_DB, gainDb: NOTCH_GAIN_DB };
    expect(gateOn(quiet, p).loudDb).toBeCloseTo(loudDb(quiet), 6);
    expect(clearsNotch(-30, -45, p)).toBe(true);
    expect(clearsNotch(-30, -45, gateOn(quiet, p))).toBe(false); // 15 dB down there is still speech
  });
});
