/**
 * The three promises of an episode's tools, judged by what is heard (lib/episode/heard-oracle.ts) and by nothing the
 * tools themselves compare with:
 *
 *   a legal draft can be built     its words are all played, in order; the build may add a few that are said
 *                                  between them, and says which
 *   check is sound                 it holds when the draft says what is heard, and fails, with the count, when not
 *   pull and sync are total        after either, check holds and the draft says what is heard, or the line that
 *                                  could not be put right is named
 *
 * On legal drafts drawn at random (random-drafts.ts), built with a sound drawn for them too, and then on
 * every edit there is of a composition and of a sequence. The random walk (episode-walk-random.test.ts) asks
 * the same after its own edits.
 *
 * Eight edits are made together, and then pulled once. Wider, by hand (60 is not drawn; each edit alone, so
 * many draws of it): HEARD_SEEDS=0-60 HEARD_EDITS=8 npx vitest run test/episode-heard-laws.test.ts
 */
import { beforeAll, describe, expect, it } from "vitest";
import { legalCut } from "../lib/episode/legal-cut.js";
import { countWords } from "../lib/episode/step-words.js";
import { getOrMake, must } from "../lib/maps.js";
import { wordKeys } from "../lib/word-key.js";
import { makeTextTau } from "../lib/store/make.js";
import { COMPOSITION, EDITS, heardClips, type Step } from "../lib/episode/walk-edits.js";
import { SEQUENCE } from "./episode-walk-edits.js";
import { build, episode125, pull, sync, tausOf, type Episode } from "./episode-walk-harness.js";
import { checkIsSound, heardOtherwise, pullHeld } from "./episode-walk-laws.js";
import { interrupted, oneInTwo, twoConversations } from "./episode-shapes.js";
import { randomDraft, soundOf } from "./random-drafts.js";
import { mulberry32 } from "./seeded-rng.js";

const [FIRST, END = FIRST + 1] = (process.env.HEARD_SEEDS ?? "0-2").split("-").map(Number);
const DRAWS = Number(process.env.HEARD_EDITS ?? 0);
const EVERY: Record<string, Step> = { ...COMPOSITION, ...SEQUENCE, ...EDITS.sync };
const SHAPES = [interrupted, episode125, twoConversations, () => oneInTwo(true)];

const drawn = async (seed: number): Promise<Episode> => {
  const ep = await SHAPES[seed % SHAPES.length](), draft = randomDraft(ep, mulberry32(seed));
  expect(legalCut(draft, ep.sources).bad).toEqual([]);
  return { ...ep, draft };
};
const made = new Map<number, Promise<Episode>>();
/** The seed's draft, built, and nothing pulled. */
const builtOf = (seed: number): Promise<Episode> => getOrMake(made, seed, async () => { const ep = await drawn(seed); return build(ep, soundOf(ep.doc, mulberry32(seed))); });

/** What a build may play that the draft does not say: it adds, and never drops or rewords. */
const ADDED = new Set(["other speaker", "inside a clip", "clip edge", "filler"]);

describe("a legal draft drawn at random", () => {
  for (let seed = FIRST; seed < END; seed++) {
    it(`seed ${seed}: it is built, what is added is counted, and a pull settles it`, async () => {
      const ep = await builtOf(seed), p = await pull(ep), heard = heardOtherwise(ep);
      expect(heard.filter((d) => !ADDED.has(d.what))).toEqual([]);
      await checkIsSound(ep, p);
      const words = heard.reduce((n, d) => n + d.plays.split(" ").length, 0);
      expect(p.places.reduce((n, x) => n + x.words, 0)).toBe(words);
      expect((await pullHeld(ep)).waits).toBe(false);
    }, 60_000);
  }
});

describe("every edit, of a composition built and not pulled", () => {
  let ep: Episode;
  beforeAll(async () => { ep = await builtOf(0); });
  it("starts from one that check fails on, for what the other speaker says inside its lines", async () => {
    expect(heardOtherwise(ep).map((d) => d.what)).toContain("other speaker");
    expect(countWords((await pull(ep)).places)).toMatch(/^\d+ word\(s\): \d+ said by the other speaker inside a line/);
  });

  /** A clip that is one whole bare paragraph of the draft. */
  const wholeNarration = (on: Episode) => {
    const bare = on.draft.split("\n\n").filter((b) => !/^[>#<]/.test(b)).map((b) => wordKeys(b).join(" "));
    return must(heardClips(on).find((t) => bare.includes(wordKeys(t.text.string).join(" "))), "a narration clip");
  };
  it("words typed beside the clip that says them, before or after it, are not taken for what is heard", async () => {
    const held: Episode = { ...ep, draft: (await pull(ep)).draft }, clip = wholeNarration(held);
    for (const after of [0, 1]) {
      const doc = structuredClone(held.doc), taus = tausOf(doc), at = taus.findIndex((t) => t.id === clip.id);
      taus.splice(at + after, 0, makeTextTau({ id: "typed", text: clip.text.string }));
      expect(heardOtherwise({ ...held, doc })).toEqual([]);
      expect(await pull({ ...held, doc })).toMatchObject({ asText: [], changes: [], draft: held.draft }); // the line plays: it waits for nothing
      taus.splice(at + 1 - after, 1); // and with its clip gone, it is only text
      expect(heardOtherwise({ ...held, doc }).map((d) => d.what)).toContain("still text");
    }
  });

  /** What is corrected in the script waits for a sync: one is run for all of a row of such edits. */
  const synced = (on: Episode, names: readonly string[], seed: number): Episode =>
    names.reduce((to, name, i) => {
      const after = edited(to, name, seed);
      return name in EDITS.sync && !(names[i + 1] in EDITS.sync) ? sync(after) : after;
    }, on);
  /** The edit as the first draw from `seed` on that finds something to do it to. */
  const edited = (on: Episode, name: string, seed: number): Episode => {
    for (let k = 0; k < 20; k++) {
      const after = EVERY[name](on, mulberry32(seed + 100 * k));
      if (after !== on) return after;
    }
    throw new Error(`nothing to ${name}`);
  };
  const names = Object.keys(EVERY), size = DRAWS ? 1 : 8;
  const groups = Array.from({ length: Math.ceil(names.length / size) }, (_, i) => names.slice(i * size, (i + 1) * size));
  it.each(groups.map((g) => [g.join(", "), g] as const))("%s", async (_, group) => {
    for (let seed = 1; seed <= (DRAWS || 1); seed++) await pullHeld(synced(ep, group, seed));
  }, 120_000);
});
