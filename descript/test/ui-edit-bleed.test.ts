/**
 * ui-edit-bleed.test.ts — the bleed fixture the editor's browser specs click (test/ui-edit-bleed.ts)
 * has exactly the two redact-other rows they use, and the fixture as shipped has none.
 *
 * Runs tau-energy-cut on the fixture's own audio (test/fixtures/ui-edit/audio, DVC: `dvc pull`),
 * as the offline editor server does. Skipped when the audio is not there.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync } from "fs";
import { gunzipSync } from "zlib";
import os from "os";
import path from "path";
import { UI_EDIT_FIXTURE, withBleeds } from "./ui-edit-bleed.js";
import type { DescriptDocument } from "../lib/types.js";

const AUDIO = path.join(path.dirname(UI_EDIT_FIXTURE), "audio");
const original = (): DescriptDocument => JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString());

type Row = {
  compName?: string;
  cls?: string;
  category?: string;
  redact?: boolean;
  speaker?: string;
  srcStart?: number;
  srcEnd?: number;
};

describe.skipIf(!existsSync(AUDIO))("the ui-edit fixture with its two bleeds", () => {
  // the energy decode caches beside the fixture's own audio, apart from the live cache (as the server does)
  let lint: (doc: DescriptDocument) => Promise<{ energyCut: Row[]; textDrift: number }>;
  beforeAll(async () => {
    process.env.STUDIO_AUDIO_CACHE ??= path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
    const { resolveProject } = await import("../lib/doc-helpers.js");
    const { resolveTrackEnergyAsync } = await import("../lib/audio/resolve-energy.js");
    const { runLint } = await import("../lib/lint/index.js");
    const { tauEnergyCutRule } = await import("../lib/lint/rules/tau-energy-cut.js");
    const { tauTextDriftRule } = await import("../lib/lint/rules/tau-text-drift.js");
    const fetcher = async (guid: string) => {
      for (const ext of ["flac", "wav"])
        if (existsSync(path.join(AUDIO, `${guid}.${ext}`))) return path.join(AUDIO, `${guid}.${ext}`);
      throw new Error(`no audio for ${guid}`);
    };
    lint = async (doc) => {
      const tracks = await resolveTrackEnergyAsync(resolveProject(doc), { sources: [], fetcher });
      const r = runLint(doc, [tauEnergyCutRule, tauTextDriftRule], { tracks });
      return {
        // the composition the specs open (`--comp ui-edit-fixture`)
        energyCut: (r.issuesByRule.get("tau-energy-cut") ?? [])
          .map((i) => i.data as Row)
          .filter((d) => d.compName === "ui-edit-fixture"),
        textDrift: (r.issuesByRule.get("tau-text-drift") ?? []).length,
      };
    };
  }, 120_000);

  it("as shipped: two loud cuts, neither a redact (the sequence carries both words as their speakers')", async () => {
    const { energyCut } = await lint(original());
    expect(energyCut).toHaveLength(2);
    expect(energyCut.filter((r) => r.redact)).toEqual([]);
  }, 120_000);

  it("with the copies: exactly the two redact-other rows the browser specs use, and no text drift", async () => {
    const { energyCut, textDrift } = await lint(withBleeds(original()));
    const redacts = energyCut
      .filter((r) => r.redact)
      .map((r) => [r.speaker, r.srcStart, r.srcEnd])
      .sort((x, y) => Number(x[1]) - Number(y[1]));
    expect(redacts).toEqual([
      ["adam", 5725.294, 5725.393],
      ["don", 5758.229, 5758.389],
    ]);
    expect(energyCut).toHaveLength(2);
    expect(textDrift, "the copies are in every clip text that plays them").toBe(0);
  }, 120_000);
});
