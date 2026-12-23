/**
 * finding-stamp.ts — where a finding is, written on it when it is detected.
 *
 *   in      a finding, and the project it was found in
 *   out     the same payload with its place on the recordings, and its track spans on the sequence
 *   not     which sequence it is on (audio/sequence-of.ts); whether two findings are one (finding-id.ts, which the page uses too: this file reads
 *           a project's audio modules, which a browser cannot load)
 */

import { sequencesOf, type Sequences, type TimeHint } from "../audio/sequence-of.js";
import { sceneClocks, trackToSeq } from "../audio/track-clock.js";
import { asSeq, asTrack, plus, later, type SeqT, type TrackT } from "../clock-types.js";
import type { TrackSeg } from "../coordinate-clock.js";
import { sequenceLabel } from "../doc-helpers.js";
import { asSeqRefId, asTrackName, type SeqRefId, type TrackName } from "../id-types.js";
import { spanClockOfRule } from "../lint/finding-span.js";
import type { RuleName } from "../lint/rule-names.js";
import { compositionOf, sequenceOf } from "../lint/subject.js";
import type { Issue } from "../lint/types.js";
import { placeAt, type OneTimeline, type Place } from "../place.js";
import type { ResolvedProject } from "../types.js";
import type { FindingProbe } from "./finding-id.js";

/** s — an end is looked up this far inside its span: it can sit exactly on a clip's edge. */
const NUDGE = 0.002;

/** A finding's span, and what says which sequence it is on. */
export interface Spanned extends TimeHint {
  srcStart: number;
  srcEnd: number;
  run?: [number, number];
}

/** Stamp a spanned finding's durable identity (`raw`) at detection time, by the clock the
 *  rule declared (lint/finding-span.ts). A SEQUENCE span shifts under every upstream spacer,
 *  so it gets its per-track spans. A TRACK span is already the durable thing — it gets none:
 *  mapping it sequence→track (what happened to every row before `spanClock` existed) hands
 *  back a different, wrong time on any project with spacers, and two unrelated findings a
 *  spacer's width apart could then match on it. Untagged rows keep the old sequence reading. */
export function stampRaw(data: unknown, clocks: OneTimeline<SeqT>): void {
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

/** The sequence a finding's times are on: the one it is about, else the one its clip plays, or its composition
 *  at its time. */
export function sequenceOfFinding(sequences: Sequences, { subject: s, at }: Pick<Issue, "subject" | "at">): SeqRefId | null {
  return sequenceOf(s) ?? sequences.of({
    ...(s.is === "clip" ? { tauId: s.id } : s.is === "recording" ? { refId: s.id } : {}),
    compositionId: compositionOf(s),
    compTime: at?.clock === "comp" ? at.t : undefined,
  });
}

/** Every stamp of a lint's findings, in place, against the document they were found in: dismissals and the
 *  History diff go by them, and an edit later moves the clocks (finding-id.ts). Over several sequences a
 *  sequence time also says whose it is. */
export function stampFindings(issues: readonly Issue[], project: ResolvedProject): void {
  const clocks = sceneClocks(project), sequences = sequencesOf(project);
  const names = new Map(project.sequences.length > 1 ? project.sequences.map((sq) => [asSeqRefId(sq.mediaRef.id), sequenceLabel(sq)]) : []);
  for (const i of issues) {
    const on = sequenceOfFinding(sequences, i), name = on ? names.get(on) : undefined;
    stampRaw(i.data, sequences.clocks(on));
    stampSeq(i.data, clocks);
    if (i.at?.clock === "seq" && name) i.at = { ...i.at, of: name };
  }
}

/** The place of a finding that no lint stamped (a batch step's own): where its sequence plays the span on
 *  each track. A track-clock rule gets none: its span already is the durable place, and
 *  mapping it as if it were sequence time is how stored filler ignores came to carry a
 *  `raw` that points somewhere else. */
export const placeOf = (sequences: Sequences, rule: RuleName, f: Spanned): Place | undefined =>
  spanClockOfRule(rule) === "seq" ? placeAt(sequences.clocks(sequences.of(f)), asSeq(f.srcStart), asSeq(f.srcEnd)) : undefined;

/** The same finding as a question to the stored ones (finding-id.ts), as `/lint` asks it of its rows. */
export const probeOf = (sequences: Sequences, rule: RuleName, f: Spanned): FindingProbe =>
  ({ rule, s0: f.srcStart, s1: f.srcEnd, run: f.run, raw: placeOf(sequences, rule, f) });
