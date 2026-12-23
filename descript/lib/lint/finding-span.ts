/**
 * lint/finding-span.ts — a finding's span, with the clock it is on.
 *
 * Every spanned finding files `srcStart`/`srcEnd` in its Issue.data. Those two numbers are
 * NOT on one clock across the rules (docs/coordinate-system.md):
 *
 *   - "track": one speaker's own recording (tau-filler's label cut span, tau-cut-sound's
 *     sliced instant). Never moves with edits; `speaker` says whose track.
 *   - "seq":   the clock of the media ref the clip cites — sequence time for a clip on the
 *     combined sequence, which is every clip in an ordinary project. Shifts for everything
 *     after an inserted spacer.
 *
 * The field name says neither, and code downstream used to assume "seq" for all of them
 * (the server mapped every span sequence→track to stamp its durable identity, so a filler's
 * track time was converted as if it were a sequence time). A rule now builds the pair with
 * one of the two constructors below, which take a typed time and record the clock in
 * `spanClock` — so the reader does not have to know the rule.
 */

import { asSeq, asTrack, type SeqT, type TrackT } from "../clock-types.js";
import { currentRule, type LiveRule, type RuleName } from "./rule-names.js";

export type SpanClock = "track" | "seq";

/** The pair and its clock travel together: a "track" span holds track times, a "seq" span
 *  sequence times, and code that narrows on `spanClock` gets the typed pair. */
export type FindingSpan =
  | { srcStart: TrackT; srcEnd: TrackT; spanClock: "track" }
  | { srcStart: SeqT; srcEnd: SeqT; spanClock: "seq" };
export type TrackSpan = Extract<FindingSpan, { spanClock: "track" }>;
export type SeqSpan = Extract<FindingSpan, { spanClock: "seq" }>;
/** What trackSpanOpt adds when there is no span. */
export type NoSpan = { srcStart?: never; srcEnd?: never; spanClock?: never };

/** The rules whose span is a track time. A rule's clock is fixed, so this table answers for
 *  rows that carry no `spanClock`: every ignore and resolved-log entry (they store only
 *  rule + span) and anything recorded before the field existed. test/finding-span-clock
 *  holds each rule's emitted `spanClock` to it. */
const TRACK_SPAN_RULES: ReadonlySet<LiveRule> = new Set<LiveRule>(["tau-filler", "tau-cut-sound"]);

/** The clock a rule files its span on (a retired name's stored spans: the clock of the rule it became). */
export const spanClockOfRule = (rule: RuleName): SpanClock => (TRACK_SPAN_RULES.has(currentRule(rule)) ? "track" : "seq");

/** A span on one speaker's own track (give `speaker` alongside it). */
export const trackSpan = (t0: TrackT, t1: TrackT): TrackSpan => ({ srcStart: t0, srcEnd: t1, spanClock: "track" });

/** A span on the clip's ref clock — sequence time. */
export const seqSpan = (s0: SeqT, s1: SeqT): SeqSpan => ({ srcStart: s0, srcEnd: s1, spanClock: "seq" });

/** The same, for spans a rule holds as optional (no span → no fields). */
export const trackSpanOpt = (t0: TrackT | undefined, t1: TrackT | undefined): TrackSpan | NoSpan =>
  t0 != null && t1 != null ? trackSpan(t0, t1) : {};

/** A span read back as plain numbers, on the clock it says, or, from a record that says none, on its rule's. */
export function spanAs(rule: RuleName, s0: number | null | undefined, s1: number | null | undefined, clock: SpanClock = spanClockOfRule(rule)): FindingSpan | NoSpan {
  if (s0 == null || s1 == null) return {};
  return clock === "track" ? trackSpan(asTrack(s0), asTrack(s1)) : seqSpan(asSeq(s0), asSeq(s1));
}

/** A row's word run (`runStart`/`runEnd`: the words of a filler, the word gap around a silence)
 *  as the pair an identity carries (lib/fst/finding-id.ts `run`); undefined unless it has both ends. */
export const runOf = <T extends number>(r: { runStart?: T | null; runEnd?: T | null }): [T, T] | undefined =>
  r.runStart != null && r.runEnd != null ? [r.runStart, r.runEnd] : undefined;

/** Read a finding's span off its Issue.data as a TRACK-time span — null if it has no span
 *  or files it on the other clock. The readers that act on a span (a redact, a spread)
 *  go through these two, so a row on the wrong clock is refused rather than re-labelled. */
export function trackSpanOf(data: unknown): { t0: TrackT; t1: TrackT } | null {
  const d = data as Partial<FindingSpan> | undefined;
  return d?.spanClock === "track" && typeof d.srcStart === "number" && typeof d.srcEnd === "number" ? { t0: d.srcStart, t1: d.srcEnd } : null;
}

/** The same for a SEQUENCE-time span. */
export function seqSpanOf(data: unknown): { s0: SeqT; s1: SeqT } | null {
  const d = data as Partial<FindingSpan> | undefined;
  return d?.spanClock === "seq" && typeof d.srcStart === "number" && typeof d.srcEnd === "number" ? { s0: d.srcStart, s1: d.srcEnd } : null;
}

/** seqSpanOf for a reader that cannot go on without one. */
export function requireSeqSpan(data: unknown, where: string): { s0: SeqT; s1: SeqT } {
  const span = seqSpanOf(data);
  if (!span) throw new Error(`${where}: expected a finding with a sequence-time span, got spanClock=${String((data as { spanClock?: unknown } | undefined)?.spanClock)}`);
  return span;
}
