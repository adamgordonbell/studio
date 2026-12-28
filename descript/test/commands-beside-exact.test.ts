/**
 * commands-beside-exact.test.ts — the law of test/commands-beside.test.ts over many more seeds, and on the
 * ui-edit episode (test/ui-edit-slice.ts). `COMMANDS_SEEDS=10` runs ten times as many.
 */
import { expect, it } from "vitest";
import type { ResolvedProject } from "../lib/types.js";
import { besideAnything, smallProjects, tally } from "./commands-harness.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { sliceEdit } from "./ui-edit-slice.js";

const TIMES = Number(process.env.COMMANDS_SEEDS ?? 1);
const DOCS: [string, () => [string, ResolvedProject][], number][] = [
  ["small documents", smallProjects, 40],
  ["an episode", () => [["ui-edit", sliceEdit()]], 24],
];
it.each(DOCS)("%s: an edit replayed on any write there is", async (_what, docs, seeds) => {
  const t = tally();
  for (const [name, p] of docs()) {
    for (let seed = 1; seed <= seeds * TIMES; seed++) besideAnything(p, `${name} ${seed}`, mulberry32(seed * 7919 + name.length * 13), t);
    await tick();
  }
  expect(t.wrong).toEqual([]);
  expect(t.cautious).toBeLessThanOrEqual(Math.ceil(t.apart * 0.03));
});
