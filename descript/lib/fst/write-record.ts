/**
 * write-record.ts — the History rows one write owes.
 *
 * In: the applied write (project before, edits, project after), what it was asked by, and the findings
 * before and after it when both are known. Out: the rows, not yet written. Must not know the log's file,
 * the lint run or the head.
 */
import { asRef } from "../clock-types.js";
import { findingText } from "../lint/finding-time.js";
import { compositionOf } from "../lint/subject.js";
import type { Issue } from "../lint/types.js";
import { cname } from "../pick-comp.js";
import type { SpreadPlan } from "../spread-edits.js";
import type { ResolvedProject } from "../types.js";
import { lanesForFinding, type AppliedLane } from "./action-log.js";
import { sameFinding, stamped, type FindingId } from "./finding-id.js";
import { recordOfWrite, reversingRow, spreadRecordOf, type AppliedWrite } from "./recorded-row.js";
import { buildActionRow, dedupeFindings, type ActionEntry, type ResolvedEntry, type Reversal } from "./resolved.js";
import type { OpLabel } from "./write-request.js";

export interface RecordedWrite extends AppliedWrite {
  op: OpLabel;
  /** when, as an ISO time */
  at: string;
  /** the composition the user was working in: a row belongs to it when nothing it changed names its own */
  comp?: string;
  spread?: SpreadPlan;
  /** the row this write reversed, and by which key */
  reversed?: ActionEntry;
  via?: "undo" | "redo";
}

/** A forward write is one row per finding it resolved, or one row with no finding when it resolved none
 *  (a trim, a drag). `findings` missing (not linted, or the lint failed) counts as none: that row holds
 *  the write's whole record and is as reversible. A reversal is one row whatever findings came back. */
export function rowsForWrite(w: RecordedWrite, findings?: { before: readonly Issue[]; after: readonly Issue[] }): ActionEntry[] {
  const { op, at, comp } = w;
  const sequence = w.pre.scope?.sequenceRefIds;
  if (w.reversed) return [reversingRow(w.reversed, w, { at, comp, sequence, via: w.via })];
  const { lanes, by } = recordOfWrite(op, w, w.spread && { by: "spread", plan: spreadRecordOf(w.spread, w.after) });
  const resolved = findings ? resolvedRows(findings.before, findings.after, { pre: w.pre, op, at, lanes, comp, sequence, by }) : [];
  if (resolved.length > 0) return resolved;
  return [buildActionRow({ op, at, lanes, comp: lanes.find((l) => l.comp)?.comp ?? comp, sequence, by }, null)];
}

/** The findings that are gone, each with the part of the write that is its own. Matched by identity (raw
 *  clock), so a spread that moves everything after it does not read as all of it resolved. */
function resolvedRows(
  before: readonly Issue[],
  after: readonly Issue[],
  w: { pre: ResolvedProject; op: OpLabel; at: string; lanes: AppliedLane[]; comp?: string; sequence?: string[]; by?: Reversal },
): ResolvedEntry[] {
  // a row's composition is stored by name
  const names = new Map(w.pre.compositions.map((c) => [c.composition.id, cname(c)]));
  const nameOf = (id: string | undefined) => (id === undefined ? undefined : names.get(id));
  const left = after.flatMap((i) => {
    const id = findingIdOf(i);
    return id ? [{ id, comp: compositionOf(i.subject) }] : [];
  });
  const gone = before.flatMap((i) => {
    const id = findingIdOf(i);
    // Per composition: a cut clears the finding in one while its like in another stays. `sameFinding`
    // does not look at the composition (a dismissal holds in all of them).
    if (!id || left.some((b) => b.comp === compositionOf(i.subject) && sameFinding(id, b.id))) return [];
    const seq = seqSpanOf(i);
    const lanes = w.lanes.length > 0 ? lanesForFinding(w.lanes, { rule: id.rule, speaker: id.speaker, s0: id.s0, s1: id.s1, raw: id.raw, seq }) : undefined;
    return [buildActionRow({ op: w.op, at: w.at, lanes, comp: nameOf(compositionOf(i.subject)) ?? w.comp, sequence: w.sequence, by: w.by }, { ...id, message: findingText(i), said: i.message })];
  });
  return dedupeFindings(gone); // one pass can find the same thing twice (mirror rows)
}

/** The span a filler's cut takes, on the clock the applied bands are on. */
const seqSpanOf = ({ data: d }: Issue): [number, number] | undefined =>
  d && "seqStart" in d && "seqEnd" in d && typeof d.seqStart === "number" && typeof d.seqEnd === "number" ? [d.seqStart, d.seqEnd] : undefined;

/** Which finding it is; null for one with no span, which has no lasting identity. */
function findingIdOf(i: Issue): FindingId | null {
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
    raw: d.raw,
  };
}
