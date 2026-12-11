import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { computeContinuerEdits } from "../lib/remove-continuers-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift";
import type { AudioFetcher } from "../lib/audio/audio-energy";
import { runRule } from "../lib/lint/inputs";

// assetGuid → local WAV path for the ep120 fixture
const FIXTURE_AUDIO: Record<string, string> = {
  "8e44a645-456f-4b06-997b-c767f3cfe858": join(__dirname, "fixtures/120/sources/kate-5min.wav"),
  "3974fd97-c580-4305-81ab-45963022175e": join(__dirname, "fixtures/120/sources/adam-5min.wav"),
};
// The two WAVs are DVC-tracked (`dvc pull descript/test/fixtures/120/sources`); skip without them.
const HAVE_AUDIO = Object.values(FIXTURE_AUDIO).every((p) => existsSync(p));
const fetchAudio: AudioFetcher = async (assetGuid) => {
  const p = FIXTURE_AUDIO[assetGuid];
  if (!p) throw new Error(`No fixture audio for assetGuid ${assetGuid}`);
  return p;
};

async function loadDoc() {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

describe.skipIf(!HAVE_AUDIO)("computeContinuerEdits", () => {
  it("returns empty edits when no words present", async () => {
    const doc = await loadDoc();
    const project = resolveProject(doc);

    // Wipe all words so no continuers detected
    for (const track of project.tracks) {
      track.alignment = [];
      track.formattedWords = [];
    }

    const { edits, continuers } = await computeContinuerEdits(project, fetchAudio);
    expect(edits).toEqual([]);
    expect(continuers).toEqual([]);
  });

  it("generates replaceTau edits with spacer specs for continuers", async () => {
    const doc = await loadDoc();
    const project = resolveProject(doc);

    const { edits, continuers, stats } = await computeContinuerEdits(project, fetchAudio);

    expect(continuers.length).toBeGreaterThan(0);
    expect(edits.length).toBeGreaterThan(0);
    expect(stats.seqEdits).toBeGreaterThan(0);

    const replaceEdits = edits.filter((e) => e.type === "replaceTau");
    const rebuildEdits = edits.filter((e) => e.type === "rebuildSequenceAlignment");

    expect(replaceEdits.length).toBeGreaterThan(0);
    // One rebuild per affected sequence — keeps combined alignment in sync
    // with the silenced regions so comp tau text/alignment pairs cleanly.
    expect(rebuildEdits.length).toBeGreaterThan(0);

    for (const edit of replaceEdits) {
      if (edit.type !== "replaceTau") continue;
      expect(edit.newTaus.length).toBeGreaterThan(1);

      // Spacer taus: gain=0, no mediaRefId
      const spacers = edit.newTaus.filter((t) => t.gain === 0);
      expect(spacers.length).toBeGreaterThan(0);
      for (const spacer of spacers) {
        expect(spacer.mediaRefId).toBeUndefined();
        expect(spacer.duration).toBeGreaterThan(0);
      }

      // Audio taus: have mediaRefId, gain > 0
      const audioTaus = edit.newTaus.filter((t) => t.gain !== 0);
      for (const at of audioTaus) {
        expect(at.mediaRefId).toBeDefined();
        expect(at.duration).toBeGreaterThan(0);
      }
    }
  });
});

describe.skipIf(!HAVE_AUDIO)("computeContinuerEdits: ep120 round-trip", () => {
  it("composition text after cascade has continuers removed", async () => {
    const doc = await loadDoc();
    let project = resolveProject(doc);

    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-comp" });
    project = applyEdits(project, createEdits);

    const { edits } = await computeContinuerEdits(project, fetchAudio);
    const result = applyEdits(project, edits);

    const resultComp = result.doc.compositions.find(c => c.name === "test-comp")!;
    const textAfter = resultComp.timeline.superTau.taus
      .map((t: { text: { string: string } }) => t.text.string)
      .join("");

    // Text should be shorter after removing continuers
    const testComp = project.doc.compositions.find(c => c.name === "test-comp")!;
    const textBefore = testComp.timeline.superTau.taus
      .map((t: { text: { string: string } }) => t.text.string)
      .join("");
    expect(textAfter.length).toBeLessThan(textBefore.length);
  });

  it("passes drift validation after applyEdits", async () => {
    const doc = await loadDoc();
    let project = resolveProject(doc);

    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-comp" });
    project = applyEdits(project, createEdits);

    const { edits } = await computeContinuerEdits(project, fetchAudio);
    const result = applyEdits(project, edits);

    const { errors } = validateDocumentDeep(result.doc);
    const driftErrors = errors.filter((e: string) => e.includes("text/alignment drift"));
    expect(driftErrors, `Drift errors:\n${driftErrors.join("\n")}`).toEqual([]);
  });

  it("introduces no NEW tau-text-drift issues vs the pre-edit baseline", async () => {
    // The tau-text-drift lint rule checks all three layers (transcript / sequenceScene
    // / composition) against Descript's d3 / lJ slice. Run it against the doc
    // before and after our edit; the count must not grow. This catches the
    // boundary-cut and silenced-region drift classes that produced UI
    // squiggles before commits 9e4318f (occupancy slice) and ba8b855 (rebuild).
    const doc = await loadDoc();
    let project = resolveProject(doc);
    const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: "test-comp" });
    project = applyEdits(project, createEdits);

    const baseline = runRule(tauTextDriftRule, project.doc).length;

    const { edits } = await computeContinuerEdits(project, fetchAudio);
    const result = applyEdits(project, edits);

    const after = runRule(tauTextDriftRule, result.doc);
    expect(
      after.length,
      `New tau-text-drift issues introduced by remove-continuers (baseline=${baseline}, after=${after.length}):\n${after.map((i) => i.message).join("\n")}`,
    ).toBeLessThanOrEqual(baseline);
  });
});
