/**
 * cited-ref.ts — what a composition clip's `mediaRefId` cites, for code that reads the tracks'
 * audio or words under the clip.
 *
 * The ref can be a sequence's combined ref or one track's own (the duplicate-audio exception,
 * docs/document-format.md), and that decides two things: which tracks may be read under the
 * clip, and how a time on the clip's own clock (`RefT`) becomes a time on each of them.
 *
 *   kind        the clip's clock   tracks that may be read     clip time → track time
 *   sequence    sequence time      that sequence's             through each track's scene clock
 *   track       that track's time  its sequence's, siblings    the same number
 *                                  included
 *   unknown     not known          all of them                 the same number
 *
 * Another sequence's track is never read under a known ref: at the same seconds it holds
 * unrelated audio (an interview against a solo narration).
 *
 * The "same number" is only certain for the cited track itself. A sibling read under a track's
 * own ref lines up only while the two scenes have not drifted apart (test/clip-ref-kinds.test.ts
 * shows what the lint rules make of it when they have).
 */

import type { TrackSeg } from "../coordinate-clock.js";
import type { ResolvedProject } from "../types.js";
import type { TrackName } from "../id-types.js";
import { refAsTrack, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import { DIRECT_CLOCK, requireClock, seqWindowToSrcIndex, trackNamesByRef } from "./track-clock.js";

/** Clip-time window → the part of it a track plays, on the track's clock; null where it plays
 *  nothing (`seqWindowToSrc`). */
type ClipWindow = (t0: SeqT, t1: SeqT) => { s0: TrackT; s1: TrackT } | null;

/** The window untouched, for a clip whose times already are the track's. Not `seqWindowToSrc`
 *  over DIRECT_CLOCK: its arithmetic can move an end by a rounding error, across an energy sample. */
const sameWindow = (t0: RefT, t1: RefT) => ({ s0: refAsTrack(t0), s1: refAsTrack(t1) });

/** Clip times go into both conversions as `SeqT`, whatever the kind, as they do into every
 *  conversion over DIRECT_CLOCK. */
export interface CitedRef {
  /** `unknown`: neither a sequence of the project nor a track with a speaker. */
  kind: "sequence" | "track" | "unknown";
  /** May this track be read under a clip citing the ref? */
  mayRead(name: TrackName): boolean;
  /** The clock that takes the clip's times to this track's, for the conversions in
   *  track-clock.ts. Throws when a sequence's track has no scene clock (`requireClock`). */
  clockOn(name: TrackName): TrackSeg[];
  /** The window conversion for this track. To scan a clip, take it once and call it per step:
   *  it searches an index built once per track. Throws as `clockOn` does. */
  windowOn(name: TrackName): ClipWindow;
}

/** Look up what a clip's `mediaRefId` cites. One `CitedRef` per ref, made on first use; `where`
 *  names the caller in the missing-clock error. */
export function citedRefs(project: ResolvedProject, clocks: Map<TrackName, TrackSeg[]>, where: string): (refId: string) => CitedRef {
  const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
  const namesByRef = trackNamesByRef(project);
  const sceneClock = (name: TrackName) => requireClock(clocks, name, where);
  const windows = new Map<TrackName, ClipWindow>();
  const sceneWindow = (name: TrackName): ClipWindow => {
    let w = windows.get(name);
    if (!w) windows.set(name, (w = seqWindowToSrcIndex(sceneClock(name))));
    return w;
  };

  const made = new Map<string, CitedRef>();
  return (refId) => {
    let ref = made.get(refId);
    if (!ref) {
      const names = namesByRef.get(refId);
      const mayRead = (name: TrackName) => !names || names.has(name); // no names: nothing says which tracks, so all of them
      ref = seqIds.has(refId)
        ? { kind: "sequence", mayRead, clockOn: sceneClock, windowOn: sceneWindow }
        : { kind: names ? "track" : "unknown", mayRead, clockOn: () => DIRECT_CLOCK, windowOn: () => sameWindow };
      made.set(refId, ref);
    }
    return ref;
  };
}
