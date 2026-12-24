/**
 * resolution-law.test.ts — every kind of offer a Problems row makes does what it says: made on a copy of the
 * project and linted again, its finding is gone, and any finding it made is one lib/fst/may-make.ts allows.
 *
 * One offer of each kind, on the stretch of ui-edit its composition plays, with made-up audio and the
 * episode's own labels. Many of each, on whole episodes: resolution-law-episodes.test.ts. The same of a
 * rule's repair: lint-repair-law.test.ts.
 */
import path from "node:path";
import { beforeAll, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { delta, knownRow } from "../lib/fst/delta.js";
import { LintReuse } from "../lib/lint/index.js";
import { must } from "../lib/maps.js";
import { COMP, loadDoc } from "./fst-commit-fuzz-util.js";
import { broken, linted, made, madeUp, offersOf, withCuts, withResidue, withSplits, OFFER_KINDS, tilesOf, type Linted } from "./resolution-law-util.js";
import { mulberry32 } from "./seeded-rng.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { sliceOf } from "./ui-edit-slice.js";

let before: Linted;
beforeAll(async () => {
  const doc = sliceOf(loadDoc(), [[5600, 5900]]); // all its compositions play
  doc.compositions = doc.compositions.filter((c) => c.name === COMP);
  const p = fullRebuild(resolveProject(doc));
  const on = { comp: COMP, labelsDir: path.join(__dirname, "fixtures/ui-edit/labels"), audio: madeUp(p, 7), reuse: new LintReuse() };
  const tiles = tilesOf(p, on, (await on.audio(p)).tracks);
  before = await linted(withSplits(withCuts(withResidue(p, COMP, tiles, 2), COMP, 3, mulberry32(3)), COMP), on);
});

it.each(OFFER_KINDS)("%s", async (kind) => {
  const offered = must(offersOf(before).find((o) => o.action.kind === kind), `a row that offers ${kind}`);
  expect(broken(offered, delta(before.rows, (await linted(made(before, offered), before.on)).rows, knownRow))).toEqual([]);
});
