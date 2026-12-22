/**
 * source-model.ts — which audio files each reference of the open project plays, and through which
 * taus. The peaks, the spectrogram and the audition read it (cli/fst-serve.ts). The files never
 * change with an edit, the taus do, so it is built again after every edit from the same paths.
 */
import type { ResolvedProject, Tau } from "../types.js";

/** Per-track PCM path paired with that track's tau list for sequence↔source remapping. */
export interface TrackSource {
  path: string;
  taus: Tau[];
}

export interface SourceModel {
  /** the main sequence's tracks: what a ref that is not in `refSources` falls back to */
  trackSources: TrackSource[];
  /** composition refId → the track(s) whose audio realises it.
   *   - sequence ref → its tracks, offsets on the sequence clock
   *   - standalone ref (its own asset: narration, an overdub) → its own file, offset = file time (no taus) */
  refSources: Map<string, TrackSource[]>;
}

/** A main-sequence track's scene taus, REQUIRED. Empty taus mean identity mapping in
 *  seqWindowSlices — right for standalone (narration) refs, never for a real track: a
 *  track whose timeline went missing would silently render its audio/words at raw
 *  source time (the guest-displacement bug — an in-memory doc lost a scene binding
 *  and every viewer surface played/drew/labelled one speaker ~10s late). Fail loudly. */
export function requireTrackTaus(tr: ResolvedProject["tracks"][number], where: string): Tau[] {
  const taus = tr.scene.timeline?.superTau?.taus;
  if (!taus || taus.length === 0) {
    const name = tr.scene.name ?? tr.mediaRef.name ?? tr.mediaRef.id;
    throw new Error(
      `${where}: track "${name}" has no scene timeline taus — refusing the identity fallback (its audio/words would be displaced to raw source time)`,
    );
  }
  return taus;
}

/** The model for `project` as it now is. `pcmById`: a track's mediaRef id → its decoded file.
 *  `held`: what was there before (after an edit or a change of sequence); `twins`: see Loaded.twins. */
export function sourceModel(
  project: ResolvedProject,
  pcmById: ReadonlyMap<string, string>,
  where: string,
  held?: { refSources: SourceModel["refSources"]; twins: boolean },
): SourceModel {
  const playing = (tracks: ResolvedProject["tracks"]) => tracks.filter((tr) => pcmById.has(tr.mediaRef.id));
  const source = (tr: ResolvedProject["tracks"][number]): TrackSource => ({ path: pcmById.get(tr.mediaRef.id)!, taus: requireTrackTaus(tr, where) });
  const refSources = new Map<string, TrackSource[]>();
  for (const seq of project.sequences) {
    const tracks = playing(seq.tracks);
    if (tracks.length) refSources.set(seq.mediaRef.id, tracks.map(source));
  }
  // Kept as they were: a standalone ref, which no edit can move (its file is sourced when its
  // composition is opened, and an edit does not open it again: without it the lane drew the main
  // tracks' audio); over twins the other twin's lanes, which an edit here never touches and a
  // second tab may be drawing from.
  for (const [id, tks] of held?.refSources ?? [])
    if (!refSources.has(id) && (held?.twins || tks.every((t) => t.taus.length === 0))) refSources.set(id, tks);
  return { trackSources: playing(project.tracks).map(source), refSources };
}
