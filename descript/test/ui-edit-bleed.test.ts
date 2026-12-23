/**
 * ui-edit-bleed.test.ts — the bleed fixture the editor's browser specs click (test/ui-edit-bleed.ts):
 * exactly one tau-cut-sound row with a mute on offer, and the fixture as shipped has none.
 *
 * Runs tau-cut-sound on the fixture's own audio (test/fixtures/ui-edit/audio, DVC: `dvc pull`) and
 * labels, as the offline editor server does. Skipped when the audio is not there.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync } from "fs";
import { gunzipSync } from "zlib";
import os from "os";
import path from "path";
import { UI_EDIT_FIXTURE, withBleeds } from "./ui-edit-bleed.js";
import type { DescriptDocument } from "../lib/types.js";
import { compositionOf } from "../lib/lint/subject.js";

const AUDIO = path.join(path.dirname(UI_EDIT_FIXTURE), "audio");
const LABELS = path.join(path.dirname(UI_EDIT_FIXTURE), "labels");
const original = (): DescriptDocument => JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString());

type Row = {
  compName?: string;
  category?: string;
  redact?: boolean;
  speaker?: string;
  mutes?: { speaker: string; s0: number; s1: number }[];
  spreadOut?: { first: string };
};

describe.skipIf(!existsSync(AUDIO))("the ui-edit fixture with its two bleeds [needs the fixture audio]", () => {
  // the energy decode caches beside the fixture's own audio, apart from the live cache (as the server does)
  let lint: (doc: DescriptDocument) => Promise<{ cuts: Row[]; textDrift: number }>;
  beforeAll(async () => {
    process.env.STUDIO_AUDIO_CACHE ??= path.join(os.homedir(), ".cache", "studio", "descript", "audio-offline");
    const { resolveProject } = await import("../lib/doc-helpers.js");
    const { resolveTrackEnergyAsync } = await import("../lib/audio/resolve-energy.js");
    const { runLint } = await import("../lib/lint/index.js");
    const { tauCutSoundRule } = await import("../lib/lint/rules/tau-cut-sound.js");
    const { tauTextDriftRule } = await import("../lib/lint/rules/tau-text-drift.js");
    const fetcher = async (guid: string) => {
      for (const ext of ["flac", "wav"])
        if (existsSync(path.join(AUDIO, `${guid}.${ext}`))) return path.join(AUDIO, `${guid}.${ext}`);
      throw new Error(`no audio for ${guid}`);
    };
    lint = async (doc) => {
      const tracks = await resolveTrackEnergyAsync(resolveProject(doc), { fetcher });
      const r = runLint(doc, [tauCutSoundRule, tauTextDriftRule], { tracks, labelsDir: LABELS });
      return {
        // the composition the specs open (`--comp ui-edit-fixture`)
        cuts: (r.issuesByRule.get("tau-cut-sound") ?? [])
          .filter((i) => compositionOf(i.subject) === doc.compositions.find((c) => c.name === "ui-edit-fixture")!.id)
          .map((i) => i.data as Row),
        textDrift: (r.issuesByRule.get("tau-text-drift") ?? []).length,
      };
    };
  }, 120_000);

  it("as shipped: two cuts through the other speaker's \"Yeah\", each with a spread and no mute (the sequence carries both words)", async () => {
    const { cuts } = await lint(original());
    expect(cuts.map((r) => [r.speaker, r.category, !!r.spreadOut, !!r.redact]).sort()).toEqual([
      ["adam", "other-word", true, false],
      ["don", "other-word", true, false],
    ]);
  }, 120_000);

  it("with the copies: exactly one mute row (adam's, no spread fits there any more), and no text drift", async () => {
    const { cuts, textDrift } = await lint(withBleeds(original()));
    const mutes = cuts.filter((r) => r.redact).map((r) => r.mutes);
    expect(mutes).toEqual([[{ speaker: "adam", s0: 5725.247, s1: 5725.412 }]]);
    // don's "Yeah" keeps its spread: a spread is offered first, a mute only where none fits
    expect(cuts.find((r) => r.speaker === "don")?.spreadOut).toBeTruthy();
    expect(cuts).toHaveLength(2);
    expect(textDrift, "the copies are in every clip text that plays them").toBe(0);
  }, 120_000);
});
