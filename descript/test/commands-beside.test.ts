/**
 * commands-beside.test.ts — an edit replayed on what somebody else has made meanwhile, by any write there is
 * (`WRITES`, test/undo-harness.ts): it takes or gives its own tape and no more, or says that it cannot.
 * Many more seeds, and an episode: test/commands-replay-exact.test.ts.
 */
import { expect, it } from "vitest";
import { besideAnything, smallProjects, tally, today, type Replay } from "./commands-harness.js";
import { mulberry32 } from "./seeded-rng.js";

const small = smallProjects();
function over(seeds: number, replay?: Replay) {
  const t = tally();
  for (const [name, p] of small) for (let seed = 1; seed <= seeds; seed++) besideAnything(p, `${name} ${seed}`, mulberry32(seed * 7919 + name.length * 13), t, replay);
  return t;
}

it("takes its own tape and no more, or is a conflict", () => {
  const t = over(4);
  expect(t.wrong).toEqual([]);
  expect(t.clean).toBeGreaterThan(t.runs * 0.7);
});
it("the check finds the same write sent again as it was, at its old times", () => {
  const asItWas: Replay = (on, a) => {
    try {
      return { is: "made", project: today(on, a.write) };
    } catch (e) {
      return { is: "conflict", project: on, why: String(e) };
    }
  };
  expect(over(10, asItWas).wrong.length).toBeGreaterThan(2);
});
