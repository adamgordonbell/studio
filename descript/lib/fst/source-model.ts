/**
 * source-model.ts — which audio files each reference of the open project plays, and through which
 * taus. The peaks, the spectrogram and the audition read it (cli/fst/read-routes.ts). The files never
 * change with an edit, the taus do, so it is built again after every edit from the same paths.
 */
import type { ResolvedProject, TrackTau } from "../types.js";
import { mustGet } from "../maps.js";

/** Per-track PCM path paired with that track's tau list for sequence↔source remapping. */
export interface TrackSource {
  path: string;
  taus: TrackTau[];
}

export interface SourceModel {
  /** the main sequence's tracks: what a request that names no ref is about */
  trackSources: TrackSource[];
  /** each sequence's ref → its tracks, offsets on the sequence clock. A standalone ref (narration, an overdub)
   *  is no track's: cli/fst/session.ts holds those. */
  refSources: Map<string, TrackSource[]>;
}

/** A main-sequence track's scene taus, REQUIRED. Empty taus mean identity mapping in
 *  seqWindowSlices — right for standalone (narration) refs, never for a real track: a
 *  track whose timeline went missing would silently render its audio/words at raw
 *  source time (the guest-displacement bug — an in-memory doc lost a scene binding
 *  and every viewer surface played/drew/labelled one speaker ~10s late). Fail loudly. */
export function requireTrackTaus(tr: ResolvedProject["tracks"][number], where: string): TrackTau[] {
  const taus = tr.scene.timeline?.superTau?.taus;
  if (!taus || taus.length === 0) {
    const name = tr.scene.name ?? tr.mediaRef.name ?? tr.mediaRef.id;
    throw new Error(
      `${where}: track "${name}" has no scene timeline taus — refusing the identity fallback (its audio/words would be displaced to raw source time)`,
    );
  }
  return taus;
}

/** The model for `project` as it now is. `pcmById`: a track's mediaRef id → its decoded file. */
export function sourceModel(project: ResolvedProject, pcmById: ReadonlyMap<string, string>, where: string): SourceModel {
  const playing = (tracks: ResolvedProject["tracks"]) => tracks.filter((tr) => pcmById.has(tr.mediaRef.id));
  const source = (tr: ResolvedProject["tracks"][number]): TrackSource => ({ path: mustGet(pcmById, tr.mediaRef.id, "decoded audio"), taus: requireTrackTaus(tr, where) });
  const refSources = new Map<string, TrackSource[]>();
  for (const seq of project.sequences) {
    const tracks = playing(seq.tracks);
    if (tracks.length) refSources.set(seq.mediaRef.id, tracks.map(source));
  }
  return { trackSources: playing(project.tracks).map(source), refSources };
}
