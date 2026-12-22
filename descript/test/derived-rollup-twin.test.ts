/**
 * A sequence whose stored combined text does not pair is rolled up from its tracks
 * (`wordsAreDerived`). Resolved while a batch edits it (an immer draft), it is rolled up from the
 * words the batch has written, not from those the document started with.
 */
import { describe, it, expect } from "vitest";
import { produce } from "immer";
import { backupDoc } from "./fixture-docs.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";

const loadDoc = (): Promise<DescriptDocument> => backupDoc("120/120-sequence-small.debackup");

/** Make the stored combined text unpairable, so the sequence's words are derived from its tracks. */
function breakCombinedText(doc: DescriptDocument): void {
  const combined = doc.mediaLibrary.mediaRefs.find((r) => r.audio?.trackSceneIds?.length)!;
  const tr = doc.transcripts.find((t) => t.timeline?.superTau?.taus?.[0]?.audioSegment?.mediaRefId === combined.id)!;
  for (const tau of tr.timeline.superTau.taus) if (tau.audioSegment?.mediaRefId) tau.text.string = "unpairable\n";
}

describe("derived roll-up while a batch edits the document", () => {
  it("takes the recording's words as they are now", async () => {
    const doc = await loadDoc();
    breakCombinedText(doc);
    let bare: string[] = [];
    const edited = produce(doc, (draft) => {
      const combined = draft.mediaLibrary.mediaRefs.find((r) => r.audio?.trackSceneIds?.length)!;
      const trackRef = draft.mediaLibrary.mediaRefs.find((r) => r.id !== combined.id && r.voiceover?.metadata?.alignment?.length)!;
      trackRef.voiceover!.metadata!.alignment![0].word = "newword";
      const seq = resolveProject(draft as DescriptDocument).sequences[0];
      expect(seq.wordsAreDerived).toBe(true);
      bare = seq.formattedWords.map((w) => w.bare);
    });
    expect(bare).toContain("newword");
    expect(bare).toEqual(resolveProject(edited).sequences[0].formattedWords.map((w) => w.bare));
    expect(resolveProject(doc).sequences[0].formattedWords.map((w) => w.bare)).not.toContain("newword");
  });
});
