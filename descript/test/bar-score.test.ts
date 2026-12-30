/** bar-score.test.ts — a score as it is written: its fields, the joins of its pieces, its volume line, and what is
 *  heard as a quiet. What it does to a composition: bar-score-plan.test.ts. */
import { describe, expect, it } from "vitest";
import { hearingOf, quietsIn, voiceLevel } from "../lib/audio/quiets.js";
import { parseBarScore } from "../lib/bar-score.js";
import { layPieces, volumeLine } from "../lib/bar-score-plan.js";
import { must } from "../lib/maps.js";

const ONE = { take: "/a/riff.wav", bpm: 120, firstBeat: 0.5, in: "end:tea#1", pieces: [{ bar: 0, bars: 2 }, { bar: 4, bars: 1, toEnd: true }] };

describe("a score", () => {
  it("fills in what is left out, and gives each bed of a list what stands beside it", () => {
    const [a, b] = parseBarScore({ ...ONE, beds: [{ in: 3 }, { in: "word:tea#1", bpm: 100, level: { under: -12 } }] });
    expect(a).toMatchObject({ bpm: 120, inGap: 0, talk: [], over: [], level: { alone: -5.5, under: -10, quiet: 1.3 }, pieces: [{ firstBeat: 0.5, on: 0, toEnd: false }, { on: 2, bars: 1, toEnd: true }] });
    expect(b).toMatchObject({ bpm: 100, level: { alone: -5.5, under: -12 } });
  });
  it("takes pieces from named takes, each with its first beat and gain, and layers over them", () => {
    const [bed] = parseBarScore({ ...ONE, takes: { bass: { file: "/a/bass.wav", firstBeat: 0.1 }, out: { file: "/a/out.wav", gain: 2 }, lead: "/a/lead.wav" },
      pieces: [{ take: "bass", bar: 1, bars: 2 }, { bar: 0, bars: 1 }, { take: "out", bar: 0, bars: 1, toEnd: true, gain: -3 }], over: [{ take: "lead", on: 1.5, bars: 2, level: -4 }] });
    expect(bed.pieces.map((p) => [p.file, p.firstBeat, p.gain])).toEqual([["/a/bass.wav", 0.1, 0], ["/a/riff.wav", 0.5, 0], ["/a/out.wav", 0, -1]]);
    expect(bed.over).toMatchObject([{ file: "/a/lead.wav", bar: 0, on: 1.5, bars: 2, level: -4 }]);
  });
  it.each([
    [{ bmp: 120 }, 'no "bmp"'], [{ pieces: [{ bar: 0 }] }, "needs bars, or toEnd"], [{ pieces: [{ bar: 0, toEnd: true }, { bar: 1, bars: 1 }] }, "only the last"],
    [{ pieces: [{ bar: 0, bars: 4 }, { bar: 0, bars: 1, on: 3 }] }, "plays until bar 4"], [{ talk: [{ word: "word:tea" }] }, "bar or after"], [{ talk: [{ word: "tea", bar: 1 }] }, 'talk[0].word'],
    [{ take: "lead" }, 'no take "lead"'], [{ pieces: [{ bar: 0, bars: 1 }], ring: { dieFrom: 1, goneBy: 2 } }, "nothing rings"], [{ in: "soon" }, "a time"],
    [{ takes: { bass: { firstBeat: 1 } } }, "takes.bass: needs file"], [{ over: [{ take: "/a/lead.wav", bars: 1 }] }, "over[0]: needs on"],
  ])("%j is refused where it is wrong", (bad, why) => { expect(() => parseBarScore({ ...ONE, ...bad })).toThrow(why); });
});

const takes = new Map([["/a/riff.wav", { mediaRefId: "r", duration: 14, label: "riff.wav" }]]);
it("pieces start on their bars, and cross as loud as one", () => {
  const [a, b] = layPieces(parseBarScore(ONE)[0], takes);
  expect([a.at, a.offset, b.at, b.offset]).toEqual([0, 0.5, 4, 8.5]);
  const lap = a.duration - 4, power = (t: number) => Math.min(1, (lap - t) / a.fadeOut) ** 2 + Math.min(1, t / b.fadeIn) ** 2;
  for (let t = 0; t <= lap; t += 0.0005) expect(Math.abs(10 * Math.log10(power(t)))).toBeLessThan(0.75);
  expect(() => layPieces(parseBarScore({ ...ONE, pieces: [{ bar: 6, bars: 2 }] })[0], takes)).toThrow("2.50 s past its end");
});
it("the music is up where nobody speaks for long enough, down as they start, and dies when told", () => {
  const [bed] = parseBarScore({ ...ONE, level: { alone: -5, under: -11 }, ring: { dieFrom: 1, goneBy: 3 } }), low = 10 ** (-6 / 20);
  const line = volumeLine(bed, [{ from: -3, to: -0.2 }, { from: 2, to: 3 }, { from: 3.5, to: 4 }], 9);
  const at = (t: number) => { const i = line.findIndex((p) => p.offset >= t), b = line[i], a = line[Math.max(0, i - 1)]; return b.offset === a.offset ? b.value : a.value + ((t - a.offset) / (b.offset - a.offset)) * (b.value - a.value); };
  expect([0, 1.5, 4.5, 7].map(at)).toEqual([1, 1, 1, 1]);
  for (const t of [2, 3.2, 4]) expect(at(t)).toBeCloseTo(low, 3);
  expect([at(8), at(9)]).toEqual([expect.closeTo(0.5, 2), 0]);
});

const SR = 8000;
/** speech from `a` to `b` s with a tail, over a quiet room */
const sound = (seconds: number, speech: [number, number][]): Float32Array => Float32Array.from({ length: seconds * SR }, (_, i) => {
  const t = i / SR, in_ = speech.find(([a, b]) => t >= a && t < b), tail = speech.find(([a, b]) => b - a > 0.1 && t >= b && t < b + 0.1);
  return Math.sin(i * 1.3) * (in_ ? 0.2 : tail ? 0.2 * 10 ** (-(t - tail[1]) * 20) : 0.0001);
});
it("a quiet starts where the tail is over and ends where a word starts; a click is no word", () => {
  const pcm = sound(6, [[0.5, 1.5], [2.5, 2.52], [3.5, 5]]), hearing = must(hearingOf(pcm, SR), "speech"), quiets = quietsIn(pcm, SR, hearing);
  expect(quiets.map((q) => [q.from, q.to].map((t) => Math.round(t * 10) / 10))).toEqual([[0, 0.5], [1.6, 3.5], [5.1, 6]]);
  // the tails are in it
  expect(Math.abs(must(voiceLevel(pcm, SR, hearing), "level") - 20 * Math.log10(0.2 / Math.SQRT2))).toBeLessThan(1);
  expect(hearingOf(new Float32Array(SR * 3), SR)).toBeNull();
});
