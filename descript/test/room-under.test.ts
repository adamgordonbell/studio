/** The room under a window's pauses: client/room-under.ts. Which tape is used is test/room-fill.test.ts. */
import { describe, expect, it } from "vitest";
import { layRoom, roomSchedule, roomUnder, type GapSpan } from "../client/room-under.js";
import { encodeWavBlob, roomInWav } from "../client/reality-render.js";

const SR = 16000;
let seed = 1;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
/** 12 s: talk of 1 s then 0.4 s of room, over and over; dead in `dead`. */
function tape(roomDb: number, dead: GapSpan[]): Float32Array {
  const room = 10 ** (roomDb / 20) * Math.sqrt(3);
  return Float32Array.from({ length: 12 * SR }, (_, i) => {
    const t = i / SR;
    return dead.some(([a, b]) => t >= a && t < b) ? 0 : t % 1.4 < 1 ? Math.sin(i / 8) * 0.25 : noise() * room;
  });
}
const level = (x: Float32Array, a: number, b: number) => 10 * Math.log10(x.subarray(Math.round(a * SR), Math.round(b * SR)).reduce((q, v) => q + v * v, 0) / ((b - a) * SR) + 1e-12);
const filled = (pcm: Float32Array, gaps: GapSpan[]) => { const out = pcm.slice(); layRoom(out, roomUnder(pcm, gaps, SR)); return out; };
const biggestStep = (x: Float32Array, a: number, b: number) => { let most = 0; for (let i = Math.round(a * SR) + 1; i < b * SR; i++) most = Math.max(most, Math.abs(x[i] - x[i - 1])); return most; };

describe("roomUnder", () => {
  it("fills every pause with the room, and changes nothing but it and its fades", () => {
    const gaps: GapSpan[] = [[2.5, 3], [6.1, 6.4]], pcm = tape(-50, gaps), out = filled(pcm, gaps);
    for (const [a, b] of gaps) for (let t = a; t < b - 0.02; t += 0.02) expect(Math.abs(level(out, t, t + 0.02) + 50)).toBeLessThan(4);
    const changed = [...out.keys()].filter((i) => out[i] !== pcm[i]).map((i) => i / SR);
    expect(changed.every((t) => gaps.some(([a, b]) => t >= a - 0.0051 && t <= b + 0.0051))).toBe(true);
  });
  it("comes in and goes out without a step, at a pause's ends and where a window ends in it", () => {
    const gaps: GapSpan[] = [[0, 0.3], [2.45, 2.75], [11.8, 12]], pcm = tape(-50, gaps), pieces = roomUnder(pcm, gaps, SR);
    expect(pieces).toHaveLength(3);
    for (const { samples } of pieces) expect(Math.max(Math.abs(samples[0]), Math.abs(samples[samples.length - 1]))).toBeLessThan(0.0002);
    const out = filled(pcm, gaps), room = biggestStep(pcm, 1.02, 1.38);
    for (const [a, b] of [[0, 0.3], [2.5, 2.74], [11.82, 12]]) expect(biggestStep(out, a, b)).toBeLessThanOrEqual(room * 1.05);
  });
  it.each([
    ["the tape's quiet is dead too", tape(-90, [[2.5, 3]]), [[2.5, 3]] as GapSpan[]],
    ["the window is all pause", new Float32Array(SR), [[0, 1]] as GapSpan[]],
    ["no stretch is given", tape(-50, []), []],
  ])("adds nothing where %s", (_, pcm, gaps) => {
    expect(roomUnder(pcm, gaps, SR)).toEqual([]);
  });
});

it("a window from the server is filled like one rendered here", async () => {
  const gaps: GapSpan[] = [[2.5, 3]], pcm = tape(-50, gaps), wav = encodeWavBlob(pcm, SR);
  const whole = encodeWavBlob(tape(-50, []), SR);
  expect(await roomInWav(whole)).toBe(whole);
  const got = Float32Array.from(new Int16Array(await (await roomInWav(wav)).arrayBuffer(), 44), (v) => v / 32767), want = filled(pcm, gaps);
  expect(got).toHaveLength(want.length);
  expect(got.every((v, i) => Math.abs(v - want[i]) < 2 / 32767)).toBe(true);
});

describe("roomSchedule", () => {
  const pieces = [{ at: SR, samples: new Float32Array(SR / 2) }, { at: 4 * SR, samples: new Float32Array(SR) }];
  it("each piece at its place, as it is", () => {
    expect(roomSchedule(pieces, SR, 0).nodes).toMatchObject([{ bufferKey: "room:0", srcOffset: 0, destTime: 1, dur: 0.5, gain: 1, xfadeIn: 0, xfadeOut: 0 }, { bufferKey: "room:1", srcOffset: 0, destTime: 4, dur: 1 }]);
  });
  it("one that is over is left out, and one under way comes in where it would have been", () => {
    expect(roomSchedule(pieces, SR, 4.25).nodes).toMatchObject([{ bufferKey: "room:1", srcOffset: 0.25, destTime: 4.25, dur: 0.75, xfadeIn: 0.005 }]);
  });
});
