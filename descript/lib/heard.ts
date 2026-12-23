/**
 * heard.ts — is this clip heard in the composition?
 *
 * A clip on the timeline is not always one the listener hears. The app leaves a struck clip
 * (`isBlocked`, its "Ignore") out of playback and out of the export, time and all, and it never
 * plays a clip whose gain is 0 or less. Whatever judges what a composition sounds like walks the
 * heard clips; whatever judges the document (its text, its ids, its leftovers) walks them all.
 */
import { plus, type RefT } from "./clock-types.js";
import { isActiveAudioTau, type ActiveAudioTau, type PlacedClip } from "./coordinate-clock.js";
import type { Tau } from "./types.js";

declare const HEARD: unique symbol;

interface HeardFlags {
  audioSegment?: { mediaRefId?: string; gain?: number };
  isBlocked?: boolean;
  isScriptClip?: boolean;
}

/** A clip `isHeard` has let through. Only it makes one: a function that takes a `HeardTau` cannot
 *  be handed a clip nobody has asked about. */
export type HeardTau<T extends HeardFlags = Tau> = ActiveAudioTau<T> & { readonly [HEARD]: true };

/** The clip plays a recording and the listener hears it: it cites media, is not struck, and its
 *  gain is above 0. No gain stored is 1. */
export function isHeard<T extends HeardFlags>(tau: T): tau is HeardTau<T> {
  return isActiveAudioTau(tau) && (tau.audioSegment.gain ?? 1) > 0;
}

/** A clip that is heard: when it plays, and which stretch of which recording. */
export interface HeardClip { tau: Tau; start: number; end: number; ref: string; source: [RefT, RefT] }
/** The heard clips of a timeline, in order (`compPlaces`, `trackPlaces`). */
export const heardClips = (places: readonly PlacedClip<number, Tau>[]): HeardClip[] =>
  places.flatMap(({ tau, start, end }) => {
    if (!isHeard(tau) || end <= start) return [];
    const { mediaRefId: ref, offset, duration } = tau.audioSegment;
    return [{ tau, start, end, ref, source: [offset, plus(offset, duration)] }];
  });
