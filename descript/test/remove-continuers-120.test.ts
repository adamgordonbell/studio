import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { computeContinuerEdits } from "../lib/remove-continuers-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import type { AudioFetcher } from "../lib/audio/audio-energy";

/**
 * Integration test: episode 120 remove-continuers pipeline.
 *
 * Two 5-minute audio tracks (Kate + Adam), real alignment data.
 * Loads backup → creates composition → runs computeContinuerEdits + applyEdits →
 * validates full output text against golden expected result.
 */

const COMP_NAME = "test-rc-comp";

const golden = JSON.parse(
  readFileSync(join(__dirname, "fixtures/120/golden-rc.json"), "utf-8"),
);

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

/** Load doc, create composition via store path, return resolved project */
async function loadWithComposition() {
  const doc = await loadDoc();
  let project = resolveProject(doc);
  const { edits: createEdits } = computeCreateCompositionEdits(project, { compositionName: COMP_NAME });
  project = applyEdits(project, createEdits);
  return project;
}

function findComp(doc: { compositions: { name?: string; timeline: { superTau: { taus: { text: { string: string } }[] } } }[] }) {
  return doc.compositions.find(c => c.name === COMP_NAME)!;
}

describe.skipIf(!HAVE_AUDIO)("remove-continuers: ep120 integration", () => {
  it("produces expected text after removing continuers", async () => {
    const project = await loadWithComposition();

    // Verify pre-RC text matches golden
    const textBefore = findComp(project.doc).timeline.superTau.taus
      .map((t: { text: { string: string } }) => t.text.string)
      .join("");
    expect(textBefore).toBe(golden.textBefore);

    // Run remove-continuers via store layer
    const { edits, continuers } = await computeContinuerEdits(project, fetchAudio);
    const updated = applyEdits(project, edits);

    // Verify continuers found
    expect(continuers.length).toBe(golden.continuersRemoved.length);

    // Verify post-RC text matches golden exactly
    const textAfter = findComp(updated.doc).timeline.superTau.taus
      .map((t: { text: { string: string } }) => t.text.string)
      .join("");
    expect(textAfter).toBe(golden.textAfter);
  });

  it("composition tau count unchanged (no splitting)", async () => {
    const project = await loadWithComposition();

    const { edits } = await computeContinuerEdits(project, fetchAudio);
    const updated = applyEdits(project, edits);

    const tauCount = findComp(updated.doc).timeline.superTau.taus.length;
    expect(tauCount).toBe(golden.tauCountAfter);
  });

  it("passes drift validation after remove-continuers", async () => {
    const project = await loadWithComposition();

    const { edits } = await computeContinuerEdits(project, fetchAudio);
    const updated = applyEdits(project, edits);

    const { errors } = validateDocumentDeep(updated.doc);
    const driftErrors = errors.filter((e: string) => e.includes("text/alignment drift"));
    expect(driftErrors, `Drift errors:\n${driftErrors.join("\n")}`).toEqual([]);
  });
});
