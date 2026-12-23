/**
 * doc-helpers.ts — small readers of a document and a resolved project, and the way in to two
 * modules most callers use beside them: the makers (lib/store/make.ts) and `resolveProject`
 * (lib/resolve-project.ts). A module that needs one of those only should import it from there.
 */

// No node:* import: the FST client bundles this module. See migration-research/12 A0.
import type { AlignmentWord, DescriptDocument, MediaRef, ResolvedProject, ResolvedSequence, VoiceoverMetadata } from "./types.js";

import type { SeqT } from "./clock-types.js";
import type { SeqRefId } from "./id-types.js";

export { resolveProject } from "./resolve-project.js";
export { formattedWordsToTau, makeTau, makeTrack } from "./store/make.js";

// ─── invalidateAlignment ─────────────────────────────────────────────────────

/**
 * Clear isAlignmentValid, so the document does not claim what an edit may have changed. The app
 * checks the text whatever the flag says (docs/document-format.md, "What the app checks").
 * Call after any mutation that changes tau text or offsets.
 */
export function invalidateAlignment(doc: DescriptDocument): void {
  if (doc.validity) {
    doc.validity.isAlignmentValid = false;
  }
}

/**
 * Write a media's word list, or (a sequence's) which track each stretch of it came from. The clips'
 * text and the sequence's words have to say the same, so who may call this is a list
 * (eslint.config.ts `studio/store-words`), and the fields cannot be assigned past it.
 */
export function storeWords(metadata: VoiceoverMetadata, to: Pick<VoiceoverMetadata, "alignment" | "alignmentSource">): void {
  Object.assign(metadata, to);
}

/** The words stored on a sequence's combined ref, which are on the sequence's clock. */
export const storedSequenceAlignment = (ref: MediaRef & { id: SeqRefId }): AlignmentWord<SeqT>[] =>
  (ref.voiceover?.metadata?.alignment ?? []) as AlignmentWord<SeqT>[];

/**
 * A sequence's user-facing name. Refs made in the app carry `name`; refs made by
 * create-project / add-media carry `displayName` (and the combined transcript's name).
 * Select sequences by this, never by `mediaRef.name` alone.
 */
export function sequenceLabel(s: ResolvedSequence): string {
  return s.mediaRef.name || (s.mediaRef as { displayName?: string }).displayName || s.transcript?.name || "";
}

/** What the resolved project leaves out of the document, one line each. */
export const leftOutLines = (project: ResolvedProject): string[] =>
  project.leftOut.map((x) => `${x.kind} "${x.name}" is left out: ${x.reason}`);

/** The sequence with tracks a command names: by label, an exact match first, then the one
 *  whose label contains `name` (case ignored; two of them are an error); without a name, the first sequence with tracks. */
export function sequenceWithTracks(project: ResolvedProject, name?: string): ResolvedSequence {
  const withTracks = project.sequences.filter((s) => s.tracks.length > 0);
  const q = name?.toLowerCase();
  const partly = q ? withTracks.filter((s) => sequenceLabel(s).toLowerCase().includes(q)) : [];
  const exact = partly.find((s) => sequenceLabel(s).toLowerCase() === q);
  if (!exact && partly.length > 1) throw new Error(`"${name}" is part of ${partly.length} sequence names: ${partly.map((s) => `"${sequenceLabel(s)}"`).join(", ")}. Give one in full`);
  const seq = q ? (exact ?? partly[0]) : withTracks[0];
  if (!seq) throw new Error(q ? `no sequence with tracks matching "${name}"` : "no sequence with tracks");
  return seq;
}
