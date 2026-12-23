/**
 * row-span.ts — a Problems row's span, read on the one clock an edit wants it on. Pure.
 */
import { asTrack, type TrackT } from "../clock-types.js";
import { asTrackName, type TrackName } from "../id-types.js";

/** A row's span as a time on ONE SPEAKER'S TRACK — what a redact of that track takes. Null
 *  when the row's span is on the clip clock instead, or the row doesn't say (never guess:
 *  a clip-clock time used as a track time lands seconds away on a spread project). */
export function rowTrackSpan(i: { spanClock?: string | null; srcStart?: number | null; srcEnd?: number | null; speaker?: string }): { speaker: TrackName; t0: TrackT; t1: TrackT } | null {
  if (i.spanClock !== "track" || i.srcStart == null || i.srcEnd == null || !i.speaker) return null;
  return { speaker: asTrackName(i.speaker), t0: asTrack(i.srcStart), t1: asTrack(i.srcEnd) };
}

/** A row's span on the CLIP clock (the ref its clip cites — sequence time on an ordinary
 *  project): what a cut, a spread and a position inside a clip take. tau-filler files this
 *  separately (seqStart/seqEnd) beside its track-time span; the other rules' span is it. */
export function rowClipSpan<T extends number>(i: { spanClock?: string | null; srcStart?: T | null; srcEnd?: T | null; seqStart?: T | null; seqEnd?: T | null }): { s0: T; s1: T } | null {
  if (i.seqStart != null && i.seqEnd != null) return { s0: i.seqStart, s1: i.seqEnd };
  if (i.spanClock !== "seq" || i.srcStart == null || i.srcEnd == null) return null;
  return { s0: i.srcStart, s1: i.srcEnd };
}
