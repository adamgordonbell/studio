/**
 * seq-mappers.ts — sequence-clock → comp-time mappers, one per SEQUENCE.
 *
 * A composition can play from several sequences, each with its own clock (e.g. an
 * interview plus a solo narration). A sequence time only means something on
 * the sequence it was taken from, so mapping it through `sequences[0]`'s clips puts a
 * narration point onto an interview clip at the same seconds (or nowhere). Every FST jump
 * target that holds a sequence time (global lint rows, resolved/ignored rows, History rows)
 * picks the mapper of the sequence it lives on — by the ref it names, or by the track it
 * names — and only falls back to `sequences[0]` when it names neither, so a single-sequence
 * project maps exactly as before.
 */

import type { ResolvedProject, Tau } from "../types.js";
import { seqToCompMapper } from "../coordinate-clock.js";
import { trackNamesByRef } from "../audio/track-clock.js";

export type SeqMapper = ReturnType<typeof seqToCompMapper>;

export function seqMappers(project: ResolvedProject, taus: Tau[]) {
  const namesByRef = trackNamesByRef(project);
  const seqRefIds = new Set<string>(project.sequences.map((sq) => sq.mediaRef.id));
  const defaultRef = project.sequences[0]?.mediaRef.id;
  const cache = new Map<string | undefined, SeqMapper>();
  const forRef = (ref: string | undefined): SeqMapper => {
    let m = cache.get(ref);
    if (!m) cache.set(ref, (m = seqToCompMapper(taus, ref)));
    return m;
  };
  /** The sequence a track (by `trackMeta` name) plays in; undefined if none. */
  const seqRefOfTrack = (name: string | undefined): string | undefined => {
    if (name == null) return undefined;
    // `name` is whatever a row names (a finding's speaker can be "both"): looked up, not trusted.
    const has = (names: ReadonlySet<string> | undefined) => names?.has(name);
    return project.sequences.find((sq) => has(namesByRef.get(sq.mediaRef.id)))?.mediaRef.id;
  };
  /** A ref if it is a sequence's combined ref, else undefined. */
  const asSeqRef = (ref: string | undefined): string | undefined => (ref && seqRefIds.has(ref) ? ref : undefined);
  /** The sequence a row lives on: the sequence ref it names, else the sequence of the track
   *  it names, else `sequences[0]` (the old single default). */
  const seqRefFor = (hint: { ref?: string; track?: string }): string | undefined =>
    asSeqRef(hint.ref) ?? seqRefOfTrack(hint.track) ?? defaultRef;
  return {
    namesByRef,
    defaultRef,
    forRef,
    seqRefOfTrack,
    asSeqRef,
    seqRefFor,
    /** Mapper for a row: see seqRefFor. */
    forHint: (hint: { ref?: string; track?: string }) => forRef(seqRefFor(hint)),
    /** Mapper for a track's own sequence (default sequence when unknown). */
    forTrack: (name: string | undefined) => forRef(seqRefOfTrack(name) ?? defaultRef),
  };
}
