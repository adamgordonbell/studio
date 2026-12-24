/**
 * label-lift.ts — putting a track's labeling on the clock its consumers use.
 *
 * `descript label` writes per-track tiles on each track's RAW source clock. Almost nothing
 * downstream works in that clock: composition taus carry SEQUENCE-timeline offsets, and the
 * combined ref they usually cite has no per-track notion at all. Reading a raw-clock label
 * against a sequence-clock offset is the standing bug in this area — it produces answers that
 * look plausible and are displaced by however much the track was cut.
 *
 * The conversion itself is `Tiling.lift`; here is which track of a project, and which recording.
 */

import type { RefT, SeqT, TrackT } from "./clock-types.js";
import type { ResolvedProject, TrackTau } from "./types.js";
import type { MarkLabel, Tilings } from "./labels.js";
import { trackSegs, toOutputSpans, type TrackSeg } from "./coordinate-clock.js";
import { Tiling, type EditedTiling } from "./tiling.js";

/** Identifies which project track a labeling belongs to. Satisfied by TrackEnergy. */
export interface LabeledTrack {
  name: string;
  speakerId: string;
}

function trackTaus(tr: ResolvedProject["tracks"][number], where: string): TrackTau[] {
  const taus = tr.scene.timeline?.superTau?.taus;
  if (!taus || taus.length === 0) {
    const name = tr.scene.name ?? tr.mediaRef.name ?? tr.mediaRef.id;
    throw new Error(
      `${where}: track "${name}" has no scene timeline taus — refusing the identity fallback (its audio/words would be displaced to raw source time)`,
    );
  }
  return taus;
}

/** The project track a labeling is of: the one whose words are that speaker's. */
const trackOf = (project: ResolvedProject, track: LabeledTrack) =>
  project.tracks.find((x) => x.formattedWords.find((w) => w.speaker)?.speaker?.speakerId === track.speakerId);

function segsOf(project: ResolvedProject, track: LabeledTrack): { segs: TrackSeg[]; refId: string } {
  const t = trackOf(project, track);
  if (!t) {
    throw new Error(
      `labels on the sequence: no project track matches energy track "${track.name}" (speakerId ${track.speakerId}) — refusing the identity fallback (labels would land at raw source time)`,
    );
  }
  return { segs: trackSegs(trackTaus(t, "labels on the sequence")), refId: t.mediaRef.id };
}

/** A track's labels where the sequence plays them. */
export function labelsToSequence(project: ResolvedProject, track: LabeledTrack, labels: EditedTiling | null): Tiling<SeqT> {
  const { segs, refId } = segsOf(project, track);
  return (labels ?? Tiling.none<TrackT>()).lift(segs, refId);
}

/** A track's review marks where the sequence plays them: one for each time any of it is heard. */
export function marksToSequence(project: ResolvedProject, track: LabeledTrack, marks: readonly MarkLabel<TrackT>[]): MarkLabel<SeqT>[] {
  if (!marks.length) return [];
  const { segs, refId } = segsOf(project, track);
  const own = segs.filter((s) => s.refId === refId);
  return marks.flatMap((m) => toOutputSpans(own, m.start, m.end).map((at) => ({ ...m, ...at })));
}

/** Labels by the media ref a clip cites, each on that ref's clock. */
export type LabelsByRef = Readonly<Record<string, Tiling<RefT>>>;

/**
 * The silence map `absorbOfferFor` takes: mediaRefId → labels, on the clock comp taus cite.
 *
 * Composition taus normally reference the COMBINED sequence ref, so the honest question for
 * them is "is the combined audio silent here" — `Tiling.combine`: silent only where every
 * track is. A track with no labels (`tilings` null) may be saying anything, so where it plays the
 * mix is unlabelled. Per-track refs are keyed too, for the duplicate-audio-tracks case where comp
 * taus cite a track directly.
 *
 * Returns an empty map when no track has a labeling. Callers treat that as "make no offer",
 * never as "everything is silent".
 */
export function silenceTilesByRef(project: ResolvedProject, tracks: { track: LabeledTrack; tilings: Tilings | null }[]): LabelsByRef {
  if (!tracks.some((t) => t.tilings)) return {};
  const out: Record<string, Tiling<RefT>> = {};
  const known = tracks.map(({ track, tilings }) => ({ refId: trackOf(project, track)?.mediaRef.id, tilings, lifted: labelsToSequence(project, track, tilings?.edited ?? null) }));
  // One combined map per SEQUENCE, from that sequence's tracks only: each sequence has its own
  // clock, and a comp may play from two (e.g. interview + narration).
  const seqs = project.sequences;
  for (const sq of seqs) {
    const inSeq = seqs.length === 1 ? known : known.filter((k) => sq.tracks.some((x) => x.mediaRef.id === k.refId));
    if (inSeq.some((k) => k.tilings)) out[sq.mediaRef.id] = Tiling.combine(inSeq.map((k) => k.lifted));
  }
  // A comp tau that cites a TRACK ref directly plays that recording by track time — the
  // track's own scene (spacers, cuts) is not in its path. So this entry is the recording's.
  for (const k of known) if (k.refId && k.tilings) out[k.refId] = k.tilings.recorded;
  return out;
}
