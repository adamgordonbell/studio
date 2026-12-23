/**
 * sequence-of.ts — which sequence a time is on.
 *
 * An episode is usually made of several sequences: the interview, and the narration. Each has its own
 * clock, and a time on one is a number that means unrelated tape on another. The time does not say which
 * it is; what is written next to it does (a clip, a media ref, a track's name).
 *
 *   in      a project, and what is known beside a time: a finding's payload, a log row, a clip's ref
 *   out     the one sequence, or null; and that sequence's tracks alone, as `placeAt` needs them
 *   owns    the order the hints are read in
 *   not     what a composition clip's own times are on (cited-ref.ts), or two sequences over the same
 *           recordings (sequence-twins.ts: such a project is read within one of them)
 *
 * Null is an answer: the time is on no sequence (an overdub's own file), or nothing beside it says which.
 * Never read it as "all of them" or "the first": both give a place in tape the time has nothing to do with.
 */

import { asComp } from "../clock-types.js";
import type { SeqT } from "../clock-types.js";
import { compSegs, toSource, type CompSeg } from "../coordinate-clock.js";
import { asSeqRefId, type SeqRefId, type TrackName } from "../id-types.js";
import { cname } from "../pick-comp.js";
import { asOneTimeline, type OneTimeline } from "../place.js";
import type { ResolvedProject } from "../types.js";
import { sceneClocks, trackNamesByRef } from "./track-clock.js";

/** What may be known beside a time. The names are those of a finding's payload (lib/lint/payloads.ts), so
 *  one is a hint as it stands. */
export interface TimeHint {
  /** the media the time is on: a sequence's combined ref, or a recording's */
  sequenceMediaRefId?: string;
  mediaRefId?: string;
  refId?: string;
  /** a clip, of a composition or of a track */
  tauId?: string;
  /** a composition, by name, and an instant of it */
  compName?: string;
  compTime?: number | null;
  /** a track's name; `speaker` can be "both", which is none */
  trackA?: string;
  interloper?: string;
  speaker?: string;
}

export interface Sequences {
  /** The sequence a time is on. The first of these that is there decides: its media ref, its clip, the clip
   *  that plays at its composition time, its track, and last that there is only one sequence. */
  of(hint: TimeHint): SeqRefId | null;
  /** The ref, when it is a sequence's own and not a recording's. */
  asSequence(ref: string | undefined): SeqRefId | null;
  /** What a sequence plays of each of its tracks, and of no other's. Nothing for null. */
  clocks(sequence: SeqRefId | null): OneTimeline<SeqT>;
}

/** The sequences of a project. The lookups are built when first asked for: keep the value for a batch. */
export function sequencesOf(project: ResolvedProject): Sequences {
  const made = <T>(make: () => T): (() => T) => { let v: { is: T } | undefined; return () => (v ??= { is: make() }).is; };
  /** each key's one sequence: null when two have it */
  const index = (pairs: (readonly [string | undefined, SeqRefId | null])[]): Map<string, SeqRefId | null> => {
    const at = new Map<string, SeqRefId | null>();
    for (const [key, seq] of pairs) if (key !== undefined) at.set(key, at.has(key) && at.get(key) !== seq ? null : seq);
    return at;
  };
  const all = project.sequences.map((sq) => ({ ref: asSeqRefId(sq.mediaRef.id), tracks: sq.tracks }));
  const own = new Map(all.map((sq) => [sq.ref as string, sq.ref]));
  const names = made(() => trackNamesByRef(project));
  const recordings = made(() => index(all.flatMap(({ ref, tracks }) => tracks.map((t) => [t.mediaRef.id, ref] as const))));
  const speakers = made(() => index(all.flatMap(({ ref }) => [...(names().get(ref) ?? [])].map((name) => [name, ref] as const))));
  const ofMedia = (ref: string | undefined): SeqRefId | null => (ref === undefined ? null : own.get(ref) ?? recordings().get(ref) ?? null);
  const clips = made(() => new Map([
    ...all.flatMap(({ ref, tracks }) => tracks.flatMap((t) => (t.scene.timeline?.superTau?.taus ?? []).map((tau) => [tau.id, ref] as const))),
    ...project.compositions.flatMap((c) => c.taus.map((tau) => [tau.id, ofMedia(tau.audioSegment?.mediaRefId)] as const)),
  ]));
  const plays = new Map<string, CompSeg[]>();
  const playedAt = (compName: string, t: number): SeqRefId | null | undefined => {
    let segs = plays.get(compName);
    if (!segs) plays.set(compName, (segs = compSegs(project.compositions.find((c) => cname(c) === compName)?.taus ?? [])));
    const there = toSource(segs, asComp(t));
    return there ? ofMedia(there.refId) : undefined;
  };
  const scene = made(() => sceneClocks(project));
  const cut = new Map<SeqRefId | null, OneTimeline<SeqT>>();

  const of = (h: TimeHint): SeqRefId | null => {
    const media = h.sequenceMediaRefId ?? h.mediaRefId ?? h.refId;
    if (media !== undefined) return ofMedia(media);
    const clip = h.tauId === undefined ? undefined : clips().get(h.tauId);
    if (clip !== undefined) return clip;
    const played = h.compName !== undefined && h.compTime != null ? playedAt(h.compName, h.compTime) : undefined;
    if (played !== undefined) return played;
    for (const name of [h.trackA, h.interloper, h.speaker]) {
      const on = name === undefined ? undefined : speakers().get(name);
      if (on !== undefined) return on;
    }
    return all.length === 1 ? all[0].ref : null;
  };
  const clocks = (sequence: SeqRefId | null): OneTimeline<SeqT> => {
    let on = cut.get(sequence);
    if (!on) {
      const mine: ReadonlySet<TrackName> = (sequence !== null && names().get(sequence)) || new Set<TrackName>();
      cut.set(sequence, (on = asOneTimeline(new Map(sequence === null ? [] : [...scene()].filter(([name]) => mine.has(name))))));
    }
    return on;
  };
  return { of, asSequence: (ref) => (ref === undefined ? null : own.get(ref) ?? null), clocks };
}
