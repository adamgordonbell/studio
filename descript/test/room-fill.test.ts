import { describe, expect, it } from "vitest";
import { deadStretches, fillGap, type Span } from "../lib/audio/room-fill.js";

const SR = 8000;
const s = (t: number) => Math.round(t * SR);
let seed = 1;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
/** Talk of 1 s, then 0.4 s of room, over and over; `gap` is dead. */
function tape(roomDb: number, gap: Span, secs = 12): Int16Array {
  const room = 32768 * 10 ** (roomDb / 20) * Math.sqrt(3);
  return Int16Array.from({ length: s(secs) }, (_, i) => (i >= gap[0] && i < gap[1] ? 0 : Math.round((i / SR) % 1.4 < 1 ? Math.sin(i / 4) * 8000 : noise() * room)));
}
const level = (x: Int16Array, [a, b]: Span) => 10 * Math.log10(x.subarray(a, b).reduce((q, v) => q + (v / 32768) ** 2, 0) / (b - a) + 1e-12);
const same = (a: Int16Array, b: Int16Array) => a.length === b.length && a.every((v, i) => v === b[i]);

describe("fillGap", () => {
  it("puts the room of the tape beside it under a gap, and changes nothing else", () => {
    const gap: Span = [s(6.1), s(6.35)], pcm = tape(-55, gap), was = pcm.slice();
    expect(fillGap(pcm, gap, [gap], SR)).toMatchObject({ filled: true });
    expect(Math.abs(level(pcm, gap) + 55)).toBeLessThan(2);
    const edge = s(0.005);
    expect(same(pcm.subarray(0, gap[0] - edge), was.subarray(0, gap[0] - edge))).toBe(true);
    expect(same(pcm.subarray(gap[1] + edge), was.subarray(gap[1] + edge))).toBe(true);
  });
  it("repeats short tape under a longer gap with no dead spot", () => {
    const gap: Span = [s(5), s(6)], pcm = tape(-55, gap);
    expect(fillGap(pcm, gap, [gap], SR)).toMatchObject({ filled: true });
    for (let t = 5; t < 5.98; t += 0.02) expect(level(pcm, [s(t), s(t + 0.02)])).toBeGreaterThan(-60);
  });
  it("leaves the gap silent where the tape around it is silent too", () => {
    const gap: Span = [s(6.1), s(6.35)], pcm = tape(-90, gap), was = pcm.slice();
    expect(fillGap(pcm, gap, [gap], SR)).toEqual({ filled: false, why: "no room heard" });
    expect(same(pcm, was)).toBe(true);
  });
  it("does not take another gap for quiet tape", () => {
    const gap: Span = [s(6.1), s(6.35)], other: Span = [s(3), s(3.3)], pcm = tape(-55, gap);
    pcm.fill(0, ...other);
    fillGap(pcm, gap, [gap, other], SR);
    expect(level(pcm, gap)).toBeGreaterThan(-58);
    expect(level(pcm, other)).toBeLessThan(-100);
  });
});

describe("deadStretches", () => {
  it("finds where every track is off, not quiet tape and not a sample or two of zero", () => {
    const gap: Span = [s(6.1), s(6.35)], pcm = tape(-55, gap);
    pcm.fill(0, s(2.5), s(2.5) + 8);
    expect(deadStretches(pcm, SR)).toHaveLength(1);
    const [a, b] = deadStretches(pcm, SR)[0];
    expect(Math.abs(a - gap[0]) + Math.abs(b - gap[1])).toBeLessThan(6);
  });
});
