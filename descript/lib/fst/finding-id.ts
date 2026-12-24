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

import { asRef, asSeq, asTrack, type RefT, type SeqT } from "../clock-types.js";
import { near, samePlace, shared, MATCH_EPS, type Place } from "../place.js";
import { asTrackName } from "../id-types.js";
import { runOf, spanClockOfRule } from "../lint/finding-span.js";
import { currentRule, holdsInstant, identitySpeaker, type RuleName } from "../lint/rule-names.js";
import type { PayloadFields } from "../lint/payloads.js";
import type { Issue } from "../lint/types.js";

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
  /** tau-cut-sound: which edge of its clip the sound is at. The two edges of a very short clip, or of a
   *  very short removed stretch, are closer than places are told apart by. Absent on entries recorded
   *  before this field, which match either. */
  cutEdge?: "start" | "end";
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
  cutEdge?: "start" | "end";
  raw: Place | undefined;
}

/** The probe for a row: the one way to ask whether a finding is a stored one. Null when the
 *  row has no span, so no identity. */
export function probeOfRow(r: SpannedRow): FindingProbe | null {
  if (r.srcStart == null || r.srcEnd == null) return null;
  return { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, run: runOf(r), cutEdge: r.cutEdge, raw: r.raw };
}

/** A finding's payload after the two stamps (finding-stamp.ts) have run on it. A rule's `check` produces the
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

/** Which finding a stamped one is; null for one with no span, which has no lasting place. */
export function findingIdOf(i: Issue): FindingId | null {
  const d = stamped(i);
  if (typeof d.srcStart !== "number" || typeof d.srcEnd !== "number") return null;
  return {
    rule: i.rule,
    speaker: typeof d.speaker === "string" ? d.speaker : undefined,
    ...(i.rule === "tau-crosstalk" ? { category: i.data.category } : {}),
    // on the clock its rule files on (spanClockOfRule), kept as that
    s0: d.srcStart,
    s1: d.srcEnd,
    run: typeof d.runStart === "number" && typeof d.runEnd === "number" ? [asRef(d.runStart), asRef(d.runEnd)] : undefined,
    ...(i.rule === "tau-cut-sound" ? { cutEdge: i.data.kind } : {}),
    raw: d.raw,
  };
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

/** Two sequence-clock findings on tracks of two sequences: whatever their times say, which are on two clocks. */
const onOtherTracks = (a: FindingProbe, b: FindingProbe): boolean =>
  spanClockOfRule(a.rule) === "seq" && spanClockOfRule(b.rule) === "seq" && !!a.raw && !!b.raw && shared(a.raw, b.raw).length === 0;

/** A sound at the start of a clip and one at its end, or at the two sides of one cut. */
const onOtherEdges = (a: FindingProbe, b: FindingProbe): boolean => !!a.cutEdge && !!b.cutEdge && a.cutEdge !== b.cutEdge;

/** Two sequence-clock findings whose word runs cannot be the same words, whatever their
 *  sequence times say: a finding lies inside its run, so two in one run start no further apart
 *  on any recording than the run is long. */
function runElsewhere(a: FindingProbe, b: FindingProbe): boolean {
  const run = a.run ?? b.run;
  if (!run || spanClockOfRule(a.rule) === "track") return false;
  const on = shared(a.raw, b.raw);
  return on.length > 0 && on.every(([p, q]) => Math.abs(p[0] - q[0]) > run[1] - run[0] + MATCH_EPS);
}

/** Same finding? rule, speaker (`identitySpeaker`) and edge of the clip must match; then the word-run span (cut-span-drift
 *  proof, unless their places on the tracks rule it out), the plain span (shift-fragile but exact for raw-clock rules), or any
 *  shared track's raw span (shift-stable). A name of a retired rule reads as the rule that
 *  replaced it (rule-names.ts). */
export function sameFinding(a: FindingProbe, b: FindingProbe): boolean {
  if (currentRule(a.rule) !== currentRule(b.rule) || identitySpeaker(a) !== identitySpeaker(b) || onOtherTracks(a, b) || onOtherEdges(a, b)) return false;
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
  // A sequence-clock rule: where both sides know their place, that decides. Their sequence times were read at two different moments, and a spacer inserted
  // in between slides one finding onto the numbers another used to have.
  return samePlace(a.raw, b.raw) ?? plain;
}
