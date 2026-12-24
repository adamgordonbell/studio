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
import { getOrMake } from "../lib/maps.js";
import { COMPOSITION, type Step } from "../lib/episode/walk-edits.js";
import { SEQUENCE } from "./episode-walk-edits.js";
import { build, episode125, pull, type Episode } from "./episode-walk-harness.js";
import { checkIsSound, heardOtherwise, pullHeld } from "./episode-walk-laws.js";
import { interrupted, oneInTwo, twoConversations } from "./episode-shapes.js";
import { randomDraft, soundOf } from "./random-drafts.js";
import { mulberry32 } from "./seeded-rng.js";

const [FIRST, END = FIRST + 1] = (process.env.HEARD_SEEDS ?? "0-2").split("-").map(Number);
const EDITS = Number(process.env.HEARD_EDITS ?? 0);
const EVERY: Record<string, Step> = { ...COMPOSITION, ...SEQUENCE };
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

  /** The edit as the first draw from `seed` on that finds something to do it to. */
  const edited = (on: Episode, name: string, seed: number): Episode => {
    for (let k = 0; k < 20; k++) {
      const after = EVERY[name](on, mulberry32(seed + 100 * k));
      if (after !== on) return after;
    }
    throw new Error(`nothing to ${name}`);
  };
  const names = Object.keys(EVERY), size = EDITS ? 1 : 8;
  const groups = Array.from({ length: Math.ceil(names.length / size) }, (_, i) => names.slice(i * size, (i + 1) * size));
  it.each(groups.map((g) => [g.join(", "), g] as const))("%s", async (_, group) => {
    for (let seed = 1; seed <= (EDITS || 1); seed++) await pullHeld(group.reduce((on, name) => edited(on, name, seed), ep));
  }, 120_000);
});
