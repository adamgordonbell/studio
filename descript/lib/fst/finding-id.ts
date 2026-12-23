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
 * Matching accepts the word-RUN span (see `run` below), the plain span (raw-clock
 * rules like tau-filler, and entries recorded before raw spans existed), OR any
 * shared track's raw span. The tolerance absorbs detector re-gridding: the
 * crosstalk scan samples on a 0.02s grid anchored at each clip's offset, so a comp
 * cut that re-anchors the grid can move a re-detected span by up to one step per
 * edge — MATCH_EPS must sit above that but far below HOLE (0.25s), the rule's
 * minimum separation between distinct findings.
 */

import { sceneClocks, trackToSeq } from "../audio/track-clock.js";
import { asSeq, asTrack, plus, later, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import { outEnd, type TrackSeg } from "../coordinate-clock.js";
import type { ResolvedProject } from "../types.js";
import { asTrackName, type TrackName } from "../id-types.js";
import { runOf, spanClockOfRule } from "../lint/finding-span.js";
import { currentRule, holdsInstant, identitySpeaker, type RuleName } from "../lint/rule-names.js";
import type { PayloadFields } from "../lint/payloads.js";

/** trackName → [rawStart, rawEnd] — the finding's span on each track's raw clock. */
export type RawSpans = Record<TrackName, [TrackT, TrackT]>;

/** A RawSpans' entries with their keys still typed as track names (`Object.entries` widens
 *  record keys to string). */
export const rawEntries = (raw: RawSpans): [TrackName, [TrackT, TrackT]][] => Object.entries(raw) as [TrackName, [TrackT, TrackT]][];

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
  raw?: RawSpans;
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
  raw: RawSpans | undefined;
}

/** The probe for a row: the one way to ask whether a finding is a stored one. Null when the
 *  row has no span, so no identity. */
export function probeOfRow(r: SpannedRow): FindingProbe | null {
  if (r.srcStart == null || r.srcEnd == null) return null;
  return { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, run: runOf(r), raw: r.raw };
}

/** Span match tolerance (s). Above detector re-grid jitter (one 0.02s scan step
 *  per edge), far below the 0.25s hole-merge that separates distinct findings. */
export const MATCH_EPS = 0.045;

/** Map endpoints just inside the span — a span edge can sit exactly on a scene-seg
 *  edge, where the half-open point map would miss. */
const NUDGE = 0.002;

/** The span [s0,s1] (sequence clock) on each track's raw clock: from the first played instant
 *  in the span to the last, per track. An endpoint that sits in a spacer (the silence a spread
 *  inserts) is pulled in to the played material next to it: a tight turn sits right where an
 *  earlier spread put its spacers, and a finding there with no track span at all has only its
 *  sequence time to go by, which every later spread upstream moves — it then reads as resolved
 *  by that spread, and its ignore stops matching. A track with nothing played in the span is
 *  left out; undefined when that is every track (the plain span stays the identity). */
export function rawSpansOf(clocks: Map<TrackName, TrackSeg[]>, s0: SeqT, s1: SeqT): RawSpans | undefined {
  const mid = (s0 + s1) / 2;
  const lo = Math.min(s0 + NUDGE, mid), hi = Math.max(s1 - NUDGE, mid);
  const out: RawSpans = {};
  let any = false;
  for (const [name, segs] of clocks) {
    let first: { out: number; t: number } | undefined, last: { out: number; t: number } | undefined;
    for (const g of segs) {
      const a = Math.max(lo, g.outStart), b = Math.min(hi, outEnd(g));
      if (b < a) continue; // this stretch of the track does not play inside the span
      if (!first || a < first.out) first = { out: a, t: g.srcStart + (a - g.outStart) * g.speed };
      if (!last || b > last.out) last = { out: b, t: g.srcStart + (b - g.outStart) * g.speed };
    }
    if (!first || !last || last.t <= first.t) continue;
    out[name] = [asTrack(first.t), asTrack(last.t)];
    any = true;
  }
  return any ? out : undefined;
}

/** A finding's payload after the two stamps below have run on it. A rule's `check` produces the
 *  payload its type declares; the server then adds, in place, the places that only make sense
 *  against the document it was linted on: `raw`, `spanSeq`, and `seq` on each mute. */
export type StampedFields = Omit<PayloadFields, "mutes"> & {
  raw?: RawSpans;
  spanSeq?: [SeqT, SeqT];
  mutes?: (NonNullable<PayloadFields["mutes"]>[number] & { seq?: [SeqT, SeqT] })[];
};

/** Read a finding of any rule after stamping. The one place the stamped shape is asserted:
 *  the stamps mutate `data`, which the rule's own type knows nothing about. */
export const stamped = (i: { data?: unknown }): StampedFields => (i.data ?? {}) as StampedFields;

/** Stamp a spanned finding's durable identity (`raw`) at detection time, by the clock the
 *  rule declared (lint/finding-span.ts). A SEQUENCE span shifts under every upstream spacer,
 *  so it gets its per-track spans. A TRACK span is already the durable thing — it gets none:
 *  mapping it sequence→track (what happened to every row before `spanClock` existed) hands
 *  back a different, wrong time on any project with spacers, and two unrelated findings a
 *  spacer's width apart could then match on it. Untagged rows keep the old sequence reading. */
export function stampRaw(data: unknown, clocks: Map<TrackName, TrackSeg[]>): void {
  const d = data as { srcStart?: unknown; srcEnd?: unknown; spanClock?: unknown; raw?: RawSpans } | undefined;
  if (!d || typeof d.srcStart !== "number" || typeof d.srcEnd !== "number") return;
  if (d.spanClock === "track") return;
  d.raw = rawSpansOf(clocks, asSeq(d.srcStart), asSeq(d.srcEnd)); // tagged "seq", or untagged and read as it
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
export function rawForFinding(project: ResolvedProject, rule: RuleName, s0: number, s1: number): RawSpans | undefined {
  return spanClockOfRule(rule) === "seq" ? rawSpansFor(project, asSeq(s0), asSeq(s1)) : undefined;
}

/** Convenience: rawSpansOf against a project's current scene clocks. */
export function rawSpansFor(project: ResolvedProject, s0: SeqT, s1: SeqT): RawSpans | undefined {
  return rawSpansOf(sceneClocks(project), s0, s1);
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
export function durableSpans(f: FindingProbe): RawSpans | undefined {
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

const near = (a: number, b: number) => Math.abs(a - b) <= MATCH_EPS;

/** A finding stored under a retired rule whose span was the stretch around what the current rule
 *  files (rule-names.ts `held`): the same one when the current row's instant, the middle of its
 *  span, is inside the stretch. */
function insideHeld(old: FindingProbe, cur: FindingProbe): boolean {
  const t = (cur.s0 + cur.s1) / 2;
  return t >= old.s0 - MATCH_EPS && t <= old.s1 + MATCH_EPS;
}

type Place = RawSpans[TrackName];
/** The two places of two sequence-clock findings on each track where both know theirs. */
const sharedPlaces = ({ raw: a }: FindingProbe, { raw: b }: FindingProbe): [Place, Place][] =>
  a && b ? rawEntries(a).flatMap(([name, at]): [Place, Place][] => (b[name] ? [[at, b[name]]] : [])) : [];

/** Two sequence-clock findings whose word runs cannot be the same words, whatever their
 *  sequence times say: a finding lies inside its run, so two in one run start no further apart
 *  on any recording than the run is long. */
function runElsewhere(a: FindingProbe, b: FindingProbe): boolean {
  const run = a.run ?? b.run;
  if (!run || spanClockOfRule(a.rule) === "track") return false;
  const shared = sharedPlaces(a, b);
  return shared.length > 0 && shared.every(([p, q]) => Math.abs(p[0] - q[0]) > run[1] - run[0] + MATCH_EPS);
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
  const shared = sharedPlaces(a, b);
  if (shared.length > 0) return shared.some(([p, q]) => near(p[0], q[0]) && near(p[1], q[1]));
  return plain;
}
