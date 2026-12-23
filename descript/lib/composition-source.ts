/**
 * What a composition was cut from, as the media Studio can download and the names it goes by.
 *
 * Descript projects come in two shapes:
 *   - a multitrack SEQUENCE: a combined mediaRef (audio.trackSceneIds) over sequenceScenes, one per
 *     camera/mic; the composition's taus point at the combined ref. Tracks are named by scene.
 *   - a single RECORDING cut directly: no sequence at all; the composition's taus point at the media
 *     ref itself (Descript's web recorder, or one imported file). The track is named by the
 *     media's displayName ("Host Name").
 * Either way a tau's audioSegment.offset is in that source's time, so keep ranges read the same. They do not
 * say which source, so a composition of several (an interview and a narration) has no keep list: refused.
 */
import { isActiveAudioTau } from "./coordinate-clock.js";
import type { MediaRef, ResolvedComposition, ResolvedSequence } from "./types.js";

export interface SourceTrack {
  /** the name --tracks matches: the sequence scene's name, or the recording's display name */
  name: string;
  mediaRef: MediaRef;
}

export interface CompositionSource {
  kind: "sequence" | "recording";
  /** for logs: the sequence's name, or the recording's */
  label: string;
  tracks: SourceTrack[];
}

export function assetGuidOf(ref: MediaRef): string | undefined {
  return ref.assetGuid || ref.guid || ref.asset?.guid;
}

function recordingName(ref: MediaRef): string {
  const r = ref as MediaRef & { displayName?: string; name?: string };
  return r.displayName || r.name || `recording-${ref.id.slice(0, 8)}`;
}

/** Everything a composition plays: whole sequences, and media its clips cite directly. A struck clip plays
 *  nothing, and a keep list leaves it out too (extract-edits.ts). */
export function compositionSources(composition: ResolvedComposition, sequences: ResolvedSequence[]): { sequences: ResolvedSequence[]; media: MediaRef[] } {
  const played = new Set(composition.taus.filter((t) => isActiveAudioTau(t)).map((t) => t.audioSegment?.mediaRefId));
  const cited = sequences.filter((s) => played.has(s.mediaRef.id));
  return { sequences: cited, media: [...composition.sourceRefs.values()].filter((r) => played.has(r.id) && !cited.some((s) => s.mediaRef.id === r.id)) };
}

const sequenceName = (seq: ResolvedSequence): string => seq.transcript.name || "(unnamed sequence)";

/** THE source of a composition. Refuses one with several: a time in it would be read on the wrong file. */
export function compositionSource(composition: ResolvedComposition, sequences: ResolvedSequence[]): CompositionSource {
  const plays = compositionSources(composition, sequences);
  const [seq, ...more] = plays.sequences;
  if (seq) {
    // one of the sequence's own recordings, cited directly, is the same source
    const other = [...more.map(sequenceName), ...plays.media.filter((r) => !seq.tracks.some((t) => t.mediaRef.id === r.id)).map(recordingName)];
    if (other.length > 0) {
      throw new Error(
        `Composition "${composition.composition.name}" plays from more than one source ("${sequenceName(seq)}", ${other.map((n) => `"${n}"`).join(", ")}), ` +
          `and its cuts can only be written for one. Use a composition that plays one sequence.`,
      );
    }
    return { kind: "sequence", label: sequenceName(seq), tracks: seq.tracks.map((t) => ({ name: t.scene.name || "unknown", mediaRef: t.mediaRef })) };
  }
  // No sequence: the composition cuts media refs directly. Only real media (with a file behind it).
  const media = plays.media.filter((r) => !r.audio?.trackSceneIds?.length && assetGuidOf(r));
  if (media.length === 0) {
    throw new Error(
      `Composition "${composition.composition.name}" has no source Studio can use: ` +
        `its clips reference neither a sequence nor a media file.`,
    );
  }
  return {
    kind: "recording",
    label: media.map(recordingName).join(", "),
    tracks: media.map((r) => ({ name: recordingName(r), mediaRef: r })),
  };
}

/**
 * A composition by id (stable across renames in Descript), else by name, case-insensitive.
 * Throws with the names available.
 */
export function findCompositionByIdOrName(
  compositions: ResolvedComposition[],
  ref: { id?: string; name?: string },
): ResolvedComposition {
  const byId = ref.id ? compositions.find((c) => c.composition.id === ref.id) : undefined;
  if (byId) return byId;
  const name = ref.name?.toLowerCase();
  const byName = name
    ? compositions.find((c) => c.composition.name?.toLowerCase() === name)
    : undefined;
  if (byName) return byName;
  const available = compositions.map((c) => `"${c.composition.name || "(unnamed)"}"`).join(", ");
  throw new Error(`Composition ${ref.name ? `"${ref.name}"` : ref.id} not found. Available: ${available}`);
}
