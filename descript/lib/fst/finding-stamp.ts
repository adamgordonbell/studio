/**
 * finding-stamp.ts — where a finding is, written on it when it is detected.
 *
 *   in      a finding's payload, and the project it was found in
 *   out     the same payload with its place on the recordings, and its track spans on the sequence
 *   owns    which sequence's tracks a finding is placed by
 *   not     whether two findings are one (finding-id.ts, which the page uses too: this file reads
 *           a project's audio modules, which a browser cannot load)
 */

import { sceneClocks, trackNamesByRef, trackToSeq } from "../audio/track-clock.js";
import { asComp, asSeq, asTrack, plus, later, type SeqT, type TrackT } from "../clock-types.js";
import { compSegs, toSource, type TrackSeg } from "../coordinate-clock.js";
import { asTrackName, type TrackName } from "../id-types.js";
import { spanClockOfRule } from "../lint/finding-span.js";
import type { RuleName } from "../lint/rule-names.js";
import { cname } from "../pick-comp.js";
import { placeAt, type Place } from "../place.js";
import type { ResolvedProject } from "../types.js";

/** s — an end is looked up this far inside its span: it can sit exactly on a clip's edge. */
const NUDGE = 0.002;

/** The clocks each finding of a project is placed by: those of the sequence it is on, by the ref or the
 *  clip it names, or the clip that plays at its composition time. Another sequence's tracks play other
 *  tape at the same seconds, which is no part of the finding. One that names none of these is placed on all. */
export function clocksOf(project: ResolvedProject): (data: unknown) => Map<TrackName, TrackSeg[]> {
  const all = sceneClocks(project);
  if (project.sequences.length < 2) return () => all;
  const names = trackNamesByRef(project), clips = new Map(project.compositions.flatMap((c) => c.taus.map((t) => [t.id, t.audioSegment?.mediaRefId])));
  const plays = new Map(project.compositions.map((c) => [cname(c), compSegs(c.taus)]));
  const cut = new Map([...names].map(([ref, on]) => [ref, new Map([...all].filter(([name]) => on.has(name)))]));
  return (data) => {
    const d = data as { mediaRefId?: string; refId?: string; tauId?: string; compName?: string; compTime?: number } | undefined;
    const there = d?.compName !== undefined && d.compTime != null ? toSource(plays.get(d.compName) ?? [], asComp(d.compTime)) : null;
    const ref = d?.mediaRefId ?? d?.refId ?? (d?.tauId && clips.get(d.tauId)) ?? there?.refId;
    return (ref && cut.get(ref)) || all;
  };
}

/** Stamp a spanned finding's durable identity (`raw`) at detection time, by the clock the
 *  rule declared (lint/finding-span.ts). A SEQUENCE span shifts under every upstream spacer,
 *  so it gets its per-track spans. A TRACK span is already the durable thing — it gets none:
 *  mapping it sequence→track (what happened to every row before `spanClock` existed) hands
 *  back a different, wrong time on any project with spacers, and two unrelated findings a
 *  spacer's width apart could then match on it. Untagged rows keep the old sequence reading. */
export function stampRaw(data: unknown, clocks: Map<TrackName, TrackSeg[]>): void {
  const d = data as { srcStart?: unknown; srcEnd?: unknown; spanClock?: unknown; raw?: Place } | undefined;
  if (!d || typeof d.srcStart !== "number" || typeof d.srcEnd !== "number") return;
  if (d.spanClock === "track") return;
  d.raw = placeAt(clocks, asSeq(d.srcStart), asSeq(d.srcEnd)); // tagged "seq", or untagged and read as it
}

/** Stamp, beside every TRACK-time span a finding offers to redact, where that span plays on
 *  the sequence clock in the document it was linted on: `spanSeq` for a track-clock row's
 *  own span, `seq` on each entry of `mutes`. The redact itself takes the track time; anything
 *  that has to line the span up with the other speakers — the A/B preview mixes every lane
 *  over one window — needs the sequence time, and the two differ by every spacer upstream.
 *  Left off when the span's edges are not in played material: no place is better than a
 *  guessed one. */
export function stampSeq(data: unknown, clocks: Map<TrackName, TrackSeg[]>): void {
  const d = data as
    | { srcStart?: unknown; srcEnd?: unknown; spanClock?: unknown; speaker?: unknown; spanSeq?: [SeqT, SeqT]; mutes?: unknown }
    | undefined;
  if (!d) return;
  const seqOf = (name: TrackName, t0: TrackT, t1: TrackT): [SeqT, SeqT] | undefined => {
    const segs = clocks.get(name);
    if (!segs) return undefined;
    const a = trackToSeq(segs, t0);
    const b = trackToSeq(segs, later(t0, plus(t1, -NUDGE))); // the end is exclusive: map a point just inside
    return a != null && b != null && b > a ? [a, plus(b, NUDGE)] : undefined;
  };
  if (d.spanClock === "track" && typeof d.speaker === "string" && typeof d.srcStart === "number" && typeof d.srcEnd === "number") {
    d.spanSeq = seqOf(asTrackName(d.speaker), asTrack(d.srcStart), asTrack(d.srcEnd)); // a track-clock row's speaker is its track
  }
  if (Array.isArray(d.mutes)) {
    for (const m of d.mutes as { speaker: string; s0: number; s1: number; seq?: [SeqT, SeqT] }[]) m.seq = seqOf(asTrackName(m.speaker), asTrack(m.s0), asTrack(m.s1)); // a mute is a per-speaker track span
  }
}

/** The `raw` to record for a finding given only its rule and span (an ignore posted by the
 *  client, a dismissal written by a batch step). A sequence-clock rule's span is mapped onto
 *  the tracks; a track-clock rule gets none — its span already is the durable place, and
 *  mapping it as if it were sequence time is how stored filler ignores came to carry a
 *  `raw` that points somewhere else. */
export function rawForFinding(project: ResolvedProject, rule: RuleName, s0: number, s1: number): Place | undefined {
  return spanClockOfRule(rule) === "seq" ? placeAt(sceneClocks(project), asSeq(s0), asSeq(s1)) : undefined;
}
