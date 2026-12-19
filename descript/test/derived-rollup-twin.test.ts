/**
 * A sequence whose stored combined text does not pair is rolled up from its tracks
 * (`wordsAreDerived`). With a twin doc (`formattedWordsFrom`) the clips come from the twin, so
 * the recordings must too — the same doc, as rebuildSequenceFromTracks' plainTrackInputs reads.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";

async function loadDoc(): Promise<DescriptDocument> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup")));
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

/** Make the stored combined text unpairable, so the sequence's words are derived from its tracks. */
function breakCombinedText(doc: DescriptDocument): void {
  const combined = doc.mediaLibrary.mediaRefs.find((r) => r.audio?.trackSceneIds?.length)!;
  const tr = doc.transcripts.find((t) => t.timeline?.superTau?.taus?.[0]?.audioSegment?.mediaRefId === combined.id)!;
  for (const tau of tr.timeline.superTau.taus) if (tau.audioSegment?.mediaRefId) tau.text.string = "unpairable\n";
}

describe("derived roll-up reads clips and recordings from the same doc", () => {
  it("takes the recording's words from the twin, as it takes the clips", async () => {
    const doc = await loadDoc();
    breakCombinedText(doc);
    const twin: DescriptDocument = JSON.parse(JSON.stringify(doc));
    const combined = twin.mediaLibrary.mediaRefs.find((r) => r.audio?.trackSceneIds?.length)!;
    const trackRef = twin.mediaLibrary.mediaRefs.find((r) => r.id !== combined.id && r.voiceover?.metadata?.alignment?.length)!;
    const first = trackRef.voiceover!.metadata!.alignment![0];
    const original = first.word;
    first.word = "twinword";

    const seq = resolveProject(doc, { formattedWordsFrom: twin }).sequences[0];
    expect(seq.wordsAreDerived).toBe(true);
    const bare = seq.formattedWords.map((w) => w.bare);
    expect(bare).toContain("twinword");
    expect(resolveProject(doc).sequences[0].formattedWords.map((w) => w.bare)).not.toContain("twinword");
    expect(original).not.toBe("twinword");
  });
});
