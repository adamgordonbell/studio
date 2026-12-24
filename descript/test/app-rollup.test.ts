import { asTrack } from "../lib/clock-types.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { appRollup, CONTINUERS, type LateAfter, type RollWord } from "../lib/text/app-rollup.js";
import { formattedWordsForSequence, formattedWordsForTrack, sequenceRollup } from "../lib/resolve-formatted-words.js";
import { makeTau } from "../lib/doc-helpers.js";

const HZ = 10;
const w = (word: string, startTime: number, endTime: number): RollWord => ({ word, startTime, endTime });
const ph = (startTime: number): RollWord => ({ word: "<PLACEHOLDER>", startTime, endTime: startTime + 0.25, placeholder: true });
/** An energy array at 10 Hz: `level` over each [from, to) span, 0 elsewhere. */
function energy(len: number, ...spans: [number, number, number][]): Uint16Array {
  const e = new Uint16Array(len * HZ);
  for (const [from, to, level] of spans) for (let i = Math.round(from * HZ); i < Math.round(to * HZ); i++) e[i] = level;
  return e;
}
const words = (picks: { word: RollWord }[]) => picks.map((p) => p.word.word);

describe("appRollup — the Descript app's roll-up", () => {
  it("keeps every real word when nobody overlaps, and never outputs placeholders", () => {
    const a = [w("hello", 0, 0.4), ph(0.4), w("there", 0.7, 1)];
    const b = [ph(0), ph(0.25), w("hi", 1.2, 1.5)];
    expect(words(appRollup([{ alignment: a }, { alignment: b }]))).toEqual(["hello", "there", "hi"]);
  });

  it("a real word beats a placeholder however loud the placeholder's track is", () => {
    const a = [w("yes", 0, 0.5)];
    const b = [ph(0), ph(0.25)];
    const out = appRollup([{ alignment: a, energies: energy(2, [0, 1, 100]) }, { alignment: b, energies: energy(2, [0, 1, 9000]) }], { hz: HZ });
    expect(words(out)).toEqual(["yes"]);
  });

  it("overlapping real words: the louder one is kept, the other skipped", () => {
    const a = [w("quiet", 0, 0.5)];
    const b = [w("loud", 0.1, 0.6)];
    const out = appRollup([{ alignment: a, energies: energy(2, [0, 1, 200]) }, { alignment: b, energies: energy(2, [0, 1, 5000]) }], { hz: HZ });
    expect(words(out)).toEqual(["loud"]);
    expect(out[0].overlap).toBe(true);
  });

  it("a filler loses to a real word over it, even when louder", () => {
    const a = [w("um", 0, 0.5)];
    const b = [w("so", 0.1, 0.4)];
    const out = appRollup([{ alignment: a, energies: energy(2, [0, 1, 9000]) }, { alignment: b, energies: energy(2, [0, 1, 100]) }], { hz: HZ });
    expect(words(out)).toEqual(["so"]);
  });

  it("a placeholder that wins a pause swallows a word that starts inside it (ep124 'You have not been')", () => {
    // A pauses after "true"; B is silent but its track reads louder over the pause. B's 1.78–2.03
    // placeholder wins that step, and A's "you" (1.95) starts before it ends — skipped.
    const a = [w("true", 0.84, 1.14), ph(1.14), ph(1.39), ph(1.64), w("you", 1.95, 2.23), w("have", 2.23, 2.36)];
    const b = [0.28, 0.53, 0.78, 1.03, 1.28, 1.53, 1.78, 2.03, 2.28].map(ph);
    const tracks = [{ alignment: a, energies: energy(3, [0.8, 1.2, 5000], [2.2, 2.4, 5000]) }, { alignment: b, energies: energy(3, [1.2, 2.2, 300]) }];
    expect(words(appRollup(tracks, { hz: HZ, silenceSwallows: true }))).toEqual(["true", "have"]);
    // ours (rule 3): silence never swallows a word
    expect(words(appRollup(tracks, { hz: HZ }))).toEqual(["true", "you", "have"]);
  });
});

describe("yeahsGiveWay: a filler or a yeah does not push out a louder word", () => {
  const texts = (a: RollWord[], ea: Uint16Array | undefined, b: RollWord[], eb: Uint16Array | undefined, yeahsGiveWay?: boolean) =>
    words(appRollup([{ alignment: a, energies: ea }, { alignment: b, energies: eb }], { hz: HZ, yeahsGiveWay }));
  // a pause first: the quiet word takes the step from that, and the merge then skips what it lies over
  const speech = [ph(0), w("work", 0.4, 0.6), w("outside", 0.6, 1), w("of", 1.1, 1.2), w("it", 2.5, 2.7)];
  const loud = energy(4, [0, 4, 7000]), faint = energy(4, [0, 4, 250]);

  it.each(["Mm-hmm.", "Yeah,", "Right", "Um", "uh-huh"])("a quiet %s that begins first", (word) => {
    const over = [w(word, 0.1, 2)];
    expect(texts(over, faint, speech, loud)).toEqual([word, "it"]);
    expect(texts(over, faint, speech, loud, true)).toEqual(["work", "outside", "of", "it"]);
  });

  it("one that would hold the floor", () => {
    // the first track spoke last and is the louder after "Yeah", so it keeps the step
    const a = [w("mean", 0, 0.4), w("Yeah", 0.5, 0.9), w("so", 1.1, 1.3)], ea = energy(3, [0, 0.4, 5000], [0.5, 0.9, 1000], [1, 3, 5000]);
    const b = [w("now", 0.5, 0.9)], eb = energy(3, [0.5, 0.9, 6000]);
    expect(texts(a, ea, b, eb)).toEqual(["mean", "Yeah", "so"]);
    expect(texts(a, ea, b, eb, true)).toEqual(["mean", "now", "so"]);
  });

  it("stays where it is the louder, where nobody talks over it, over another yeah, and where there is no level", () => {
    const yeah = [w("Yeah", 0.1, 2)];
    expect(texts(yeah, loud, speech, faint, true)).toEqual(["Yeah", "it"]);
    expect(texts(yeah, faint, [w("it", 2.5, 2.7)], loud, true)).toEqual(["Yeah", "it"]);
    expect(texts(yeah, faint, [ph(0), w("okay", 0.4, 0.8)], loud, true)).toEqual(["Yeah"]);
    expect(texts(yeah, undefined, speech, undefined, true)).toEqual(["Yeah", "it"]);
  });

  it("what it gives way to is read from its first word, a quieter one too", () => {
    const b = [ph(0), w("If", 0.3, 0.5), w("you", 0.5, 0.8)], eb = energy(3, [0.3, 0.5, 100], [0.6, 0.8, 9000]);
    expect(texts([w("yeah", 0.1, 1)], faint, b, eb, true)).toEqual(["If", "you"]);
  });

  it("no other word gives way", () => {
    expect(texts([w("Now", 0.1, 2)], faint, speech, loud, true)).toEqual(["Now", "it"]);
  });

  it("what is left is the tracks' own words, in order, none over another", () => {
    let seed = 5;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let changed = 0;
    for (let n = 0; n < 300; n++) {
      const tracks = [0, 1].map(() => {
        let t = 0;
        const alignment = Array.from({ length: 20 }, () => {
          const from = (t += rnd() * 0.5);
          t += 0.1 + rnd() * (rnd() < 0.2 ? 1.5 : 0.4);
          return w(["yeah", "um", "work", "it", "right", "so"][Math.floor(rnd() * 6)], from, t);
        });
        return { alignment, energies: Uint16Array.from({ length: 400 }, () => rnd() * 9000) };
      });
      const said = appRollup(tracks, { hz: HZ, yeahsGiveWay: true });
      for (const [i, p] of said.entries()) {
        expect(tracks[p.track].alignment).toContain(p.word);
        if (i) expect(p.word.startTime).toBeGreaterThanOrEqual(said[i - 1].word.endTime);
      }
      if (words(said).join() !== words(appRollup(tracks, { hz: HZ })).join()) changed++;
    }
    expect(changed).toBeGreaterThan(100);
  });

  it("knows the listener's words the episode format drops", () => {
    const line = readFileSync(join(__dirname, "../../episode-format/src/episode_format/assemble.py"), "utf8").match(/CONTINUER_LINE = .*?Adam:\\s\*\(\?:([^)]*)\)/);
    expect(line?.[1].split("|").map((x) => x.toUpperCase().replace("-", "")).sort()).toEqual([...CONTINUERS].sort());
  });
});

describe("lateWords: a word of another track that starts late in the pick is read too", () => {
  /** "hello" 0-1 s, loudest in the tenth from 0.3; the other track's word is the louder, or the quieter. */
  const hello = w("hello", 0, 1), e = energy(3, [0, 0.3, 3000], [0.3, 0.4, 6000], [0.4, 1, 3000]);
  const merged = (other: RollWord[], level: number, lateWords?: LateAfter, more = {}) =>
    appRollup([{ alignment: [hello], energies: e }, { alignment: [ph(0), ...other], energies: energy(3, [0, 3, level]) }], { hz: HZ, lateWords, ...more }).map(({ word }) => [word.word, word.startTime, word.endTime]);

  it.each(["peak", "third"] as const)("one that starts after the %s; the first ends where it starts", (part) => {
    const there = w("there", 0.7, 1.3);
    expect(merged([there], 9000)).toEqual([["hello", 0, 1]]);
    for (const level of [100, 9000]) expect(merged([there], level, part)).toEqual([["hello", 0, 0.7], ["there", 0.7, 1.3]]);
  });

  it("the tracks' own words are left as they are", () => {
    const there = w("there", 0.7, 1.3);
    merged([there], 9000, "peak");
    expect([hello, there]).toEqual([w("hello", 0, 1), w("there", 0.7, 1.3)]);
  });

  it.each(["peak", "third"] as const)("not one that starts before the %s: skipped as ever, the louder too", (part) => {
    expect(merged([w("there", 0.27, 0.6)], 9000, part)).toEqual([["hello", 0, 1]]);
  });

  it("between the loudest tenth's start and its end is before it; between a third and the peak is after a third only", () => {
    expect(merged([w("there", 0.38, 0.6)], 100, "peak")).toEqual([["hello", 0, 1]]);
    expect(merged([w("there", 0.38, 0.6)], 100, "third")).toEqual([["hello", 0, 0.38], ["there", 0.38, 0.6]]);
  });

  it("without levels there is no peak, and a third is still a third", () => {
    const tracks = [{ alignment: [hello] }, { alignment: [ph(0), w("there", 0.7, 1.3)] }];
    expect(words(appRollup(tracks, { lateWords: "peak" }))).toEqual(["hello"]);
    expect(words(appRollup(tracks, { lateWords: "third" }))).toEqual(["hello", "there"]);
  });

  it("a yeah gives way before it is asked what is late in it", () => {
    const yeah = [{ alignment: [w("Yeah", 0, 1)], energies: e }, { alignment: [ph(0), w("there", 0.7, 1.3)], energies: energy(3, [0, 3, 9000]) }];
    expect(words(appRollup(yeah, { hz: HZ, lateWords: "peak" }))).toEqual(["Yeah", "there"]);
    expect(words(appRollup(yeah, { hz: HZ, lateWords: "peak", yeahsGiveWay: true }))).toEqual(["there"]);
  });
});

describe("formattedWordsForSequence", () => {
  const taus = [makeTau({ text: "hello there", mediaRefId: "refA", offset: asTrack(0), duration: 2 })];
  const alignment = asRawWords([{ word: "hello", startTime: 0, endTime: 0.5 }, { word: "there", startTime: 0.8, endTime: 1.2 }]);

  it("is the roll-up whenever every track has word timings", () => {
    const input = [{ formattedWords: formattedWordsForTrack(taus, alignment), taus, alignment }];
    expect(formattedWordsForSequence(input).map((x) => x.formatted)).toEqual(sequenceRollup([{ taus, alignment }]).map((x) => x.formatted));
    expect(formattedWordsForSequence(input).map((x) => x.formatted)).toEqual(["hello", "there"]);
  });
});
