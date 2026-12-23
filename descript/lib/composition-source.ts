/**
 * What a composition was cut from, as the media Studio can download and the names it goes by.
 *
 * Descript projects come in two shapes:
 *   - a multitrack SEQUENCE: a combined mediaRef (audio.trackSceneIds) over sequenceScenes, one per
 *     camera/mic; the composition's taus point at the combined ref. Tracks are named by scene.
 *   - a single RECORDING cut directly: no sequence at all; the composition's taus point at the media
 *     ref itself (Descript's web recorder, or one imported file). The track is named by the
 *     media's displayName ("Host Name").
 * A composition may play several: an interview, a narration, an overdub. A time means nothing without the
 * source it is on, and a keep list has no way to name one, so each source has a list of its own
 * (`compositionCuts`): every clip with a recording behind it is in exactly one.
 */
import { editsFileName, extractKeeps, formatEditsFile, keptClips, keptSeconds, type EditsMeta, type KeepRange } from "./extract-edits.js";
import type { MediaRef, ResolvedComposition, ResolvedSequence } from "./types.js";

export interface SourceTrack {
  /** the name --tracks matches: the sequence scene's name, or the recording's display name. No two of a
   *  composition's tracks share one: the second is named with its source too. */
  name: string;
  mediaRef: MediaRef;
}

/** One source of a composition, and what the composition plays of it. */
export interface SourceCut {
  kind: "sequence" | "recording";
  /** for logs: the sequence's name, or the recording's */
  label: string;
  /** the sequence's combined ref, or the recording's */
  refId: string;
  tracks: SourceTrack[];
  /** in composition order, each with the composition time it starts at */
  keeps: KeepRange[];
}

export interface CompositionCuts {
  /** the sequences, in the project's order, then the recordings cut directly */
  cuts: SourceCut[];
  /** media the composition plays that no recording stands behind, so no list can be written for its clips */
  leftOut: { name: string; clips: number }[];
}

export function assetGuidOf(ref: MediaRef): string | undefined {
  return ref.assetGuid || ref.guid || ref.asset?.guid;
}

function recordingName(ref: MediaRef): string {
  const r = ref as MediaRef & { displayName?: string; name?: string };
  return r.displayName || r.name || `recording-${ref.id.slice(0, 8)}`;
}

const sequenceName = (seq: ResolvedSequence): string => seq.transcript.name || "(unnamed sequence)";

/** What a composition plays of each of its sources. Throws when none has a recording behind it. */
export function compositionCuts(composition: ResolvedComposition, sequences: readonly ResolvedSequence[]): CompositionCuts {
  const clips = new Map<string, number>();
  for (const { tau } of keptClips(composition)) {
    const ref = tau.audioSegment.mediaRefId ?? "";
    clips.set(ref, (clips.get(ref) ?? 0) + 1);
  }
  const names = new Set<string>(); // as files, which is where two of a name would meet
  const taken = new Set<string>();
  const cut = (kind: SourceCut["kind"], label: string, refId: string, tracks: SourceTrack[]): SourceCut => {
    // a sequence's own recording, cited directly, is that sequence: its tracks play together
    const mine = new Set([refId, ...tracks.map((t) => t.mediaRef.id)].filter((id) => !taken.has(id)));
    for (const id of mine) taken.add(id);
    const named = tracks.map((t) => {
      const name = [t.name, `${t.name} (${label})`, `${t.name} ${t.mediaRef.id.slice(0, 8)}`].find((n) => !names.has(editsFileName(n))) ?? `${t.name} ${t.mediaRef.id}`;
      names.add(editsFileName(name));
      return { ...t, name };
    });
    return { kind, label, refId, tracks: named, keeps: extractKeeps(composition, mine) };
  };
  const cuts = sequences
    .filter((s) => clips.has(s.mediaRef.id))
    .map((s) => cut("sequence", sequenceName(s), s.mediaRef.id, s.tracks.map((t) => ({ name: t.scene.name || "unknown", mediaRef: t.mediaRef }))));
  const leftOut: CompositionCuts["leftOut"] = [];
  for (const [id, n] of clips) {
    if (taken.has(id)) continue;
    const ref = composition.sourceRefs.get(id);
    // Only real media (with a file behind it).
    if (ref && !ref.audio?.trackSceneIds?.length && assetGuidOf(ref)) cuts.push(cut("recording", recordingName(ref), id, [{ name: recordingName(ref), mediaRef: ref }]));
    else leftOut.push({ name: ref ? recordingName(ref) : `media ${id || "with no id"}, not in the project`, clips: n });
  }
  if (cuts.length === 0) {
    throw new Error(
      `Composition "${composition.composition.name}" has no source Studio can use: ` +
        `its clips reference neither a sequence nor a media file.`,
    );
  }
  return { cuts, leftOut };
}

/** The keep list of one source, as an .edits.msm. Beside another source each keep says where it plays: the
 *  list alone plays its own keeps back to back. */
export const cutFile = (cut: SourceCut, all: CompositionCuts, meta: Omit<EditsMeta, "positions" | "description">, file: string): string =>
  formatEditsFile(cut.keeps, { ...meta, description: `${file} — ordered keep ranges from source recording`, positions: all.cuts.length > 1 });

/** The track of a cut that a project's record names (project.yaml): its recording, else its name. */
export function recordedTrack(cuts: readonly SourceCut[], rec: { name: string; assetGuid?: string }): { cut: SourceCut; track: SourceTrack } | undefined {
  const all = cuts.flatMap((cut) => cut.tracks.map((track) => ({ cut, track })));
  const same = all.filter((t) => rec.assetGuid && assetGuidOf(t.track.mediaRef) === rec.assetGuid);
  return same.find((t) => t.track.name === rec.name) ?? same[0] ?? all.find((t) => t.track.name === rec.name);
}

/** What the lists cannot say, a line each: a source nothing was written for, and clips with no recording. */
export function notCarried(all: CompositionCuts, written: ReadonlySet<SourceCut>): string[] {
  return [
    ...all.cuts.filter((c) => !written.has(c)).map((c) => `"${c.label}" also plays, ${keptSeconds(c.keeps).toFixed(1)} s in ${c.keeps.length} pieces: no track of it is in this project`),
    ...all.leftOut.map((l) => `"${l.name}" has no recording behind it: ${l.clips} clip${l.clips === 1 ? "" : "s"} left out`),
  ];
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
