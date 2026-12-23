/**
 * lint/finding-time.ts — when a finding is, as a value with its clock.
 *
 * A rule's message says WHAT it found; WHERE is `Issue.at`, never written into the text. Whoever
 * prints a finding puts the two together with `findingText`, and whoever sorts, places or compares
 * one reads the value. So a time can be moved to the clock the reader works on (a composition's)
 * without editing a sentence, and a time on the sequence clock always says that it is.
 *
 * Bundled into the browser client: nothing here may import node or the rules.
 */

import type { CompT, SeqT } from "../clock-types.js";
import { formatTime } from "../utils.js";
import { currentRule } from "./rule-names.js";

/** A point in the sequence, or a stretch of it (`end`). */
export interface SeqTime {
  clock: "seq";
  t: SeqT;
  end?: SeqT;
  /** the sequence's name, where a project has several (fst/finding-stamp.ts) */
  of?: string;
}
/** A point or a stretch of a composition. `seq`: a finding its rule placed on the sequence, since
 *  given its place in the composition being looked at. */
export interface CompTime {
  clock: "comp";
  t: CompT;
  end?: CompT;
  seq?: SeqTime;
}
export type FindingTime = CompTime | SeqTime;

export const atSeq = (t: SeqT, end?: SeqT): SeqTime => ({ clock: "seq", t, ...(end !== undefined ? { end } : {}) });
export const atComp = (t: CompT, end?: CompT, seq?: SeqTime): CompTime => ({ clock: "comp", t, ...(end !== undefined ? { end } : {}), ...(seq ? { seq } : {}) });

/** A sequence finding's time once its place in a composition is known: from `start`, to `end` when it
 *  is a stretch. A stretch the composition plays out of order has only its start. */
export const placedIn = (at: SeqTime, start: CompT, end?: CompT): CompTime => atComp(start, at.end !== undefined && end !== undefined && end > start ? end : undefined, at);

/** "1:35", or "1:35–1:40" for a stretch that ends in a later second. */
const span = (at: FindingTime): string => {
  const from = formatTime(at.t);
  const to = at.end === undefined ? from : formatTime(at.end);
  return to === from ? from : `${from}–${to}`;
};

const seqLabel = (at: SeqTime, time: string): string => `seq ${time}${at.of === undefined ? "" : ` in "${at.of}"`}`;

/** Where a finding starts: "0:37" in the composition, "seq 95:17" on the sequence, and in which one where
 *  there are several: `seq 95:17 in "narration"`. */
export const startLabel = (at: FindingTime): string => (at.clock === "seq" ? seqLabel(at, formatTime(at.t)) : formatTime(at.t));

/** A finding's time in full. A stretch of the sequence placed in a composition gives both. */
export function timeLabel(at: FindingTime): string {
  if (at.clock === "seq") return seqLabel(at, span(at));
  return at.seq?.end === undefined ? span(at) : `${span(at)} (${seqLabel(at.seq, span(at.seq))})`;
}

/** A finding as one line: its time, then what it says. */
export const findingText = (f: { at?: FindingTime; message: string }): string => (f.at ? `${timeLabel(f.at)}: ${f.message}` : f.message);

/** How a row that does not say what it is about is known: one recorded before rows did (`about`,
 *  fst/routes.ts), or a review mark. Its rule, what it says and the time its rule gave it. That is the sequence's for a finding placed from there: its composition
 *  time moves with every edit upstream. A row recorded before `said` had its rule's time at the
 *  front of its message, which is the form the key has. A retired rule's name reads as the current one. */
export function rowKey(r: { rule: string; message?: string; said?: string; at?: FindingTime }): string {
  const rule = currentRule(r.rule);
  if (r.said === undefined) return `${rule}|${r.message ?? ""}`;
  const filed = r.at?.clock === "comp" ? (r.at.seq ?? r.at) : r.at;
  return `${rule}|${filed ? `${span(filed)}: ` : ""}${r.said}`;
}
