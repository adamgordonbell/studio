/**
 * resolution-law-sweep.test.ts — the law of test/resolution-law.test.ts on the slice of ui-edit after many random
 * cuts: an offer of every kind on every rule and category with made-up audio, and one of every kind with the
 * episode's own, where the checkout has it.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { resolveProjectEnergy, resolveTrackEnergyAsync } from "../lib/audio/resolve-energy.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { madeUp, sweepDamaged, type Setup } from "./resolution-law-util.js";
import { sliceRolledUp } from "./ui-edit-slice.js";

const UI_EDIT = path.join(__dirname, "fixtures/ui-edit"), AUDIO = path.join(UI_EDIT, "audio");
const on = { comp: COMP, labelsDir: path.join(UI_EDIT, "labels") };

const decoded: Setup["audio"] = async (p) => {
  const fetcher: AudioFetcher = (guid) => Promise.resolve(path.join(AUDIO, `${guid}.flac`));
  const refs = new Set(p.compositions.flatMap((c) => c.taus.flatMap((t) => t.audioSegment?.mediaRefId ?? [])));
  return { mix: await resolveProjectEnergy(p, refs, { fetcher }), tracks: await resolveTrackEnergyAsync(p, { fetcher }) };
};


it.each([1, 2])("made-up audio, cuts %i", async (seed) => {
  const { tried, wrong } = await sweepDamaged(sliceRolledUp(), { ...on, audio: madeUp(sliceRolledUp(), seed) }, seed, 20, "row");
  expect(wrong).toEqual([]);
  expect(tried.size).toBeGreaterThan(8);
});

it.skipIf(!fs.existsSync(AUDIO))("its own audio [needs the fixture audio]", async () => {
  const { tried, wrong } = await sweepDamaged(sliceRolledUp(), { ...on, audio: decoded }, 1, 20, "kind");
  expect(wrong).toEqual([]);
  expect(tried.size).toBeGreaterThan(8);
});
