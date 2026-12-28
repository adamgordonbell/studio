/**
 * row-span.ts — a Problems row's span, read on the one clock an edit wants it on. Pure.
 */
import { asRef, asTrack, type TrackT } from "../clock-types.js";
import type { IgnoreEntry } from "./ignores.js";
import { asTrackName, type TrackName } from "../id-types.js";

/** A row's span as a time on ONE SPEAKER'S TRACK — what a redact of that track takes. Null
 *  when the row's span is on the clip clock instead, or the row doesn't say (never guess:
 *  a clip-clock time used as a track time lands seconds away on a spread project). */
export function rowTrackSpan(i: { spanClock?: string | null; srcStart?: number | null; srcEnd?: number | null; speaker?: string }): { speaker: TrackName; t0: TrackT; t1: TrackT } | null {
  if (i.spanClock !== "track" || i.srcStart == null || i.srcEnd == null || !i.speaker) return null;
  return { speaker: asTrackName(i.speaker), t0: asTrack(i.srcStart), t1: asTrack(i.srcEnd) };
}

/** What is kept of a row that is dismissed. */
export const ignoredRow = ({ rule, speaker, s0, s1, run, cutEdge, raw, text, comp }: Omit<IgnoreEntry, "s0" | "s1" | "run" | "at"> & { s0: number; s1: number; run?: [number, number] }): IgnoreEntry =>
  ({ rule, speaker, s0: asRef(s0), s1: asRef(s1), run: run && [asRef(run[0]), asRef(run[1])], cutEdge, raw, text, comp });

/** Where a mute of a filler's row runs: from quiet to quiet, or to the dip before the next word. With neither, the word: what
 *  follows it in the row's span is the pause a cut would take too, and a word in there that is silent already is another clip. */
export function fillerMuteSpan(i: Parameters<typeof rowTrackSpan>[0] & { quiet?: { t0: TrackT; t1: TrackT }; runEnd?: number | null }): ReturnType<typeof rowTrackSpan> {
  const row = rowTrackSpan(i);
  if (!row) return null;
  if (i.quiet) return { ...row, ...i.quiet };
  return i.runEnd != null && i.runEnd > row.t0 && i.runEnd < row.t1 ? { ...row, t1: asTrack(i.runEnd) } : row;
}

/** A row's span on the CLIP clock (the ref its clip cites — sequence time on an ordinary
 *  project): what a cut, a spread and a position inside a clip take. tau-filler files this
 *  separately (seqStart/seqEnd) beside its track-time span; the other rules' span is it. */
export function rowClipSpan<T extends number>(i: { spanClock?: string | null; srcStart?: T | null; srcEnd?: T | null; seqStart?: T | null; seqEnd?: T | null }): { s0: T; s1: T } | null {
  if (i.seqStart != null && i.seqEnd != null) return { s0: i.seqStart, s1: i.seqEnd };
  if (i.spanClock !== "seq" || i.srcStart == null || i.srcEnd == null) return null;
  return { s0: i.srcStart, s1: i.srcEnd };
}
