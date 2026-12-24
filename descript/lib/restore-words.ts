/**
 * lib/restore-words.ts — a backup's words put back on a live document's recordings, every cut left as
 * it is (`descript restore-alignment`).
 */
import { applyEdits } from "./store/apply-edits.js";
import type { Edit } from "./store/types.js";
import { holdsRecordedText } from "./coordinate-clock.js";
import { resolveProject, storeWords } from "./doc-helpers.js";
import { mustGet } from "./maps.js";
import { recordingWords } from "./recording-words.js";
import { renderFormattedWords } from "./text/formatted-word.js";
import { sliceFormattedWords } from "./text/resolve-formatted-words.js";
import type { AlignmentWord, DescriptDocument, FormattedWord, MediaRef, ResolvedProject, Tau } from "./types.js";

const findRef = (doc: DescriptDocument, id: string): MediaRef | undefined =>
  doc.mediaLibrary.mediaRefs.find((r) => r.id === id);
/** How many words a recording has. */
export const alignLen = (doc: DescriptDocument, id: string): number =>
  findRef(doc, id)?.voiceover?.metadata?.alignment?.length ?? 0;

/** Re-render each clip's text from the recording's words via the read path's 50%-occupancy slice.
 *  Struck clips too: they keep their text, and it is checked and played again when un-struck. */
function regenTausFromSource(taus: Tau[], srcFW: FormattedWord[], refId: string): void {
  for (const tau of taus) {
    if (!holdsRecordedText(tau) || tau.audioSegment.mediaRefId !== refId) continue;
    const seg = tau.audioSegment;
    const sliced = sliceFormattedWords(srcFW, seg.offset, seg.duration);
    const trailing = tau.text?.string?.match(/(\s*)$/)?.[1] || " ";
    tau.text = { ...tau.text, string: sliced.length ? renderFormattedWords(sliced).trimEnd() + trailing : " " };
  }
}

export const tausOf = (scene: { timeline?: { superTau?: { taus?: Tau[] } } }): Tau[] => scene.timeline?.superTau?.taus ?? [];

/** A recording as the backup has it: its raw alignment, and every word of it formatted. */
export interface BackupWords { fw: FormattedWord[]; align: AlignmentWord[]; scene: string }

/** The backup's words by media ref. Every word of the recording, silenced there or not: a
 *  recording's own transcript shows them all, and the live project may play what the backup
 *  silences. */
export function backupWords(backup: ResolvedProject): Map<string, BackupWords> {
  const out = new Map<string, BackupWords>();
  for (const t of backup.tracks) {
    const align = findRef(backup.doc, t.mediaRef.id)?.voiceover?.metadata?.alignment;
    if (align) out.set(t.mediaRef.id, { fw: recordingWords(t), align, scene: t.scene?.name || "" });
  }
  return out;
}

/** The live document with the backup's words on each of `refIds`: the alignment, the text of
 *  every clip of the recording (tracks and its own transcript), and the sequences rolled up. */
export function restoreWords(doc: DescriptDocument, refIds: string[], srcByRef: Map<string, BackupWords>): ResolvedProject {
  for (const id of refIds) {
    const src = mustGet(srcByRef, id, "backup words");
    const ref = findRef(doc, id);
    if (!ref?.voiceover?.metadata) throw new Error(`mediaRef ${id} missing voiceover.metadata`);
    storeWords(ref.voiceover.metadata, { alignment: src.align.map((w) => ({ ...w })) });
    for (const scene of doc.sequenceScenes ?? []) regenTausFromSource(tausOf(scene), src.fw, id);
    for (const tr of doc.transcripts ?? []) regenTausFromSource(tausOf(tr), src.fw, id);
  }
  const proj2 = resolveProject(doc);
  // full: the tracks were rewritten in place above, so a partial rebuild would diff them against
  // themselves, see no change, and keep the shrunken stored words
  const edits: Edit[] = proj2.sequences.map((s) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id, full: true } as Edit));
  return applyEdits(proj2, edits);
}
