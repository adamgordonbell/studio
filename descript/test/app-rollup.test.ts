import { describe, it, expect, afterEach } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { appRollup, type RollWord } from "../lib/text/app-rollup.js";
import { formattedWordsForSequence, formattedWordsForTrack, setRollup, useAppRollup } from "../lib/resolve-formatted-words.js";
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
    const out = appRollup(
      [{ alignment: a, energies: energy(3, [0.8, 1.2, 5000], [2.2, 2.4, 5000]) }, { alignment: b, energies: energy(3, [1.2, 2.2, 300]) }],
      { hz: HZ },
    );
    expect(words(out)).toEqual(["true", "have"]);
  });
});

describe("DESCRIPT_ROLLUP flag", () => {
  afterEach(() => setRollup(undefined));
  const taus = [makeTau({ text: "hello there", mediaRefId: "refA", offset: 0, duration: 2 })];
  const alignment = asRawWords([{ word: "hello", startTime: 0, endTime: 0.5 }, { word: "there", startTime: 0.8, endTime: 1.2 }]);
  const input = [{ formattedWords: formattedWordsForTrack(taus, alignment), taus, alignment }];

  it("is on unless DESCRIPT_ROLLUP=ours", () => {
    const env = process.env.DESCRIPT_ROLLUP;
    try {
      delete process.env.DESCRIPT_ROLLUP;
      expect(useAppRollup()).toBe(true);
      process.env.DESCRIPT_ROLLUP = "ours";
      expect(useAppRollup()).toBe(false);
    } finally {
      if (env === undefined) delete process.env.DESCRIPT_ROLLUP;
      else process.env.DESCRIPT_ROLLUP = env;
    }
  });

  it("routes formattedWordsForSequence through the app roll-up when on, with the same words here", () => {
    setRollup("ours");
    const ours = formattedWordsForSequence(input);
    setRollup("app");
    const app = formattedWordsForSequence(input);
    expect(app.map((x) => x.bare)).toEqual(ours.map((x) => x.bare));
    expect(app.map((x) => x.formatted)).toEqual(["hello", "there"]);
  });
});
