/**
 * track-sequences.ts — the sequences a track edit reaches.
 *
 * One recording can back a track in several sequences, and each sequence keeps its own combined
 * copy of the words (docs/document-format.md, "The four layers"). An edit to a track's clips or
 * words therefore owes a rebuild to every sequence that contains the track; one that is left out
 * keeps the old words, and its text drifts from the audio.
 *
 * Tracks are named by media ref id, which twin sequences share. Type-only imports keep this safe
 * for the browser bundle.
 */

import type { ResolvedProject, ResolvedSequence } from "./types.js";
import type { Edit } from "./store/types.js";

/** The sequences that contain any of these tracks, in the project's order. */
export function sequencesWithTrack(project: ResolvedProject, trackRefIds: ReadonlySet<string>): ResolvedSequence[] {
  return project.sequences.filter((seq) => seq.tracks.some((t) => trackRefIds.has(t.mediaRef.id)));
}

/** The rebuilds owed after editing those tracks: one per sequence that contains any of them.
 *  They go after the track edits in the batch. */
export function rebuildsForTracks(project: ResolvedProject, trackRefIds: ReadonlySet<string>): Edit[] {
  return sequencesWithTrack(project, trackRefIds).map((seq) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id }));
}
