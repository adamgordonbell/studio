/**
 * fst/finding-id.ts — the durable identity of a lint finding.
 *
 * A finding's `srcStart/srcEnd` span is its identity for ignores, the resolved
 * log, and the viewer's cursor — but the sequence-clock rules (tau-crosstalk,
 * tau-suspect-seam) report spans on the SEQUENCE clock, and edits that insert
 * time (spread) shift every downstream sequence instant, so a plain-span match
 * breaks for everything after the edit point. The RAW track clock never shifts
 * (raw WAVs are immutable), so the durable identity is the span mapped onto each
 * track's raw clock at detection time.
 *
 * That place, and when two are one, are lib/place.ts's. Matching here accepts the word-RUN span (see
 * `run` below), the plain span (raw-clock rules like tau-filler, and entries recorded before places
 * were), or the place.
 */

import { sceneClocks, trackNamesByRef, trackToSeq } from "../audio/track-clock.js";
import { asComp, asSeq, asTrack, plus, later, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import { compSegs, toSource, type TrackSeg } from "../coordinate-clock.js";
import { near, placeAt, samePlace, shared, MATCH_EPS, type Place } from "../place.js";
import { cname } from "../pick-comp.js";
import type { ResolvedProject } from "../types.js";
import { asTrackName, type TrackName } from "../id-types.js";
import { runOf, spanClockOfRule } from "../lint/finding-span.js";
import { currentRule, holdsInstant, identitySpeaker, type RuleName } from "../lint/rule-names.js";
import type { PayloadFields } from "../lint/payloads.js";

export interface FindingId {
  rule: RuleName;
  speaker?: string;
  /** What kind it was when recorded (tau-crosstalk). For display: an edit beside the finding can
   *  change it, so it is never compared. */
  category?: string;
  /** The span, on the clock the RULE files it on (lint/finding-span.ts `spanClockOfRule`):
   *  track time on `speaker`'s track for tau-filler / tau-cut-sound, sequence time as of
   *  the moment it was recorded for the rest. Never read these as a position without asking
   *  which — `durableSpans` below is the way to a place that survives edits. */
  s0: RefT;
  s1: RefT;
  /** Stable word-run span (same clock as s0/s1) for rules whose CUT span can shift
   *  under re-labeling: tau-filler's two-signal seam upgrade moves cutStart up to
   *  ~120ms and re-labeling moves the tail (cutEnd), so a veto keyed on the cut span
   *  (s0/s1) slips when the row is rescored. The run anchors don't move. Absent on
   *  entries recorded before this field, and on rules with no separate run/cut span. */
  run?: [RefT, RefT];
  raw?: Place;
}

/** A finding as a QUESTION — "is this the same finding as that stored one?" — built from a
 *  lint row or a request, whose spans are still bare numbers. Only identity is compared, so
 *  nothing here is read as a position; a stored FindingId (typed spans) is one too. */
export type FindingProbe = Omit<FindingId, "s0" | "s1" | "run"> & { s0: number; s1: number; run?: [number, number] };

/** What a finding says of itself, as a lint row or a batch step holds it. `raw` may be
 *  undefined (a track-clock rule, a span nothing plays in) but may not be left out: without it
 *  a sequence-clock finding is matched on sequence times, which any earlier spread has moved. */
export interface SpannedRow {
  rule: RuleName;
  speaker?: string;
  srcStart?: number | null;
  srcEnd?: number | null;
  runStart?: number | null;
  runEnd?: number | null;
  raw: Place | undefined;
}

/** The probe for a row: the one way to ask whether a finding is a stored one. Null when the
 *  row has no span, so no identity. */
export function probeOfRow(r: SpannedRow): FindingProbe | null {
  if (r.srcStart == null || r.srcEnd == null) return null;
  return { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, run: runOf(r), raw: r.raw };
}

/** s — an end is looked up this far inside its span: it can sit exactly on a clip's edge. */
const NUDGE = 0.002;

/** A finding's payload after the two stamps below have run on it. A rule's `check` produces the
 *  payload its type declares; the server then adds, in place, the places that only make sense
 *  against the document it was linted on: `raw`, `spanSeq`, and `seq` on each mute. */
export type StampedFields = Omit<PayloadFields, "mutes"> & {
  raw?: Place;
  spanSeq?: [SeqT, SeqT];
  mutes?: (NonNullable<PayloadFields["mutes"]>[number] & { seq?: [SeqT, SeqT] })[];
};

/** Read a finding of any rule after stamping. The one place the stamped shape is asserted:
 *  the stamps mutate `data`, which the rule's own type knows nothing about. */
export const stamped = (i: { data?: unknown }): StampedFields => (i.data ?? {}) as StampedFields;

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

/** Where a finding sits on the clocks that never move: track name → [start, end] in that
 *  track's own time. A track-clock rule's span IS that (on `speaker`'s track); a
 *  sequence-clock rule's is the `raw` stamped at detection. Undefined when there is none
 *  (a sequence span inside cut material, an entry older than `raw`) — then only the recorded
 *  sequence time is left, which is stale after any upstream spacer.
 *
 *  A track-clock entry's own `raw` is deliberately not read: until `stampRaw` learned the
 *  clocks, those were produced by converting the track time as if it were a sequence time,
 *  and the stored ignores / resolved rows from then still carry the wrong numbers. */
export function durableSpans(f: FindingProbe): Place | undefined {
  if (spanClockOfRule(f.rule) === "track") return f.speaker ? { [asTrackName(f.speaker)]: [asTrack(f.s0), asTrack(f.s1)] } : undefined; // a track-clock finding's speaker is its track
  return f.raw;
}

/** A recorded finding's span as sequence time: only a rule that files on the sequence clock
 *  has one. It is the time as recorded, stale after any spacer inserted upstream since — ask
 *  `durableSpans` first and fall back to this. With durableSpans, the one place a stored
 *  span is given its clock; everything else reads it through one of the two. */
export function recordedSeqSpan(f: FindingProbe): [SeqT, SeqT] | null {
  return spanClockOfRule(f.rule) === "seq" ? [asSeq(f.s0), asSeq(f.s1)] : null;
}

/** A finding stored under a retired rule whose span was the stretch around what the current rule
 *  files (rule-names.ts `held`): the same one when the current row's instant, the middle of its
 *  span, is inside the stretch. */
function insideHeld(old: FindingProbe, cur: FindingProbe): boolean {
  const t = (cur.s0 + cur.s1) / 2;
  return t >= old.s0 - MATCH_EPS && t <= old.s1 + MATCH_EPS;
}

/** Two sequence-clock findings whose word runs cannot be the same words, whatever their
 *  sequence times say: a finding lies inside its run, so two in one run start no further apart
 *  on any recording than the run is long. */
function runElsewhere(a: FindingProbe, b: FindingProbe): boolean {
  const run = a.run ?? b.run;
  if (!run || spanClockOfRule(a.rule) === "track") return false;
  const on = shared(a.raw, b.raw);
  return on.length > 0 && on.every(([p, q]) => Math.abs(p[0] - q[0]) > run[1] - run[0] + MATCH_EPS);
}

/** Same finding? rule + speaker (`identitySpeaker`) must match; then the word-run span (cut-span-drift
 *  proof, unless their places on the tracks rule it out), the plain span (shift-fragile but exact for raw-clock rules), or any
 *  shared track's raw span (shift-stable). A name of a retired rule reads as the rule that
 *  replaced it (rule-names.ts). */
export function sameFinding(a: FindingProbe, b: FindingProbe): boolean {
  if (currentRule(a.rule) !== currentRule(b.rule) || identitySpeaker(a) !== identitySpeaker(b)) return false;
  if (holdsInstant(a.rule) !== holdsInstant(b.rule)) return holdsInstant(a.rule) ? insideHeld(a, b) : insideHeld(b, a);
  if (runElsewhere(a, b)) {
    // the runs' numbers were read before and after a spread: they say nothing
  } else if (a.run && b.run) {
    if (near(a.run[0], b.run[0]) && near(a.run[1], b.run[1])) return true;
  } else if (a.run || b.run) {
    // One side predates `run` (a legacy ignore entry). Those stored s0 = the run
    // start (cutStart == run start before any upgrade), so bridge on that stable
    // endpoint — the cut end (s1) isn't a run coordinate. Distinct filler runs for
    // one speaker start >0.1s apart, well outside MATCH_EPS, so start alone is safe.
    if (a.run && near(a.run[0], b.s0)) return true;
    if (b.run && near(b.run[0], a.s0)) return true;
  }
  const plain = near(a.s0, b.s0) && near(a.s1, b.s1);
  // A track-clock rule's plain span is already the durable one; any `raw` it carries is the
  // mis-converted kind (see durableSpans).
  if (spanClockOfRule(a.rule) === "track") return plain;
  // A sequence-clock rule: where both sides know their place on a shared track, that
  // decides. Their sequence times were read at two different moments, and a spacer inserted
  // in between slides one finding onto the numbers another used to have.
  return samePlace(a.raw, b.raw) ?? plain;
}
