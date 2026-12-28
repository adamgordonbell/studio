/**
 * write-record.ts — the History rows one write owes.
 *
 * In: the applied write (project before, edits, project after), what it was asked by, and the findings
 * before and after it when both are known. Out: the rows, not yet written. Must not know the log's file,
 * the lint run or the head.
 */
import { findingText } from "../lint/finding-time.js";
import { compositionOf } from "../lint/subject.js";
import type { Issue } from "../lint/types.js";
import { cname } from "../pick-comp.js";
import { resolveTrack, trackSpeakerName } from "../address.js";
import { plus } from "../clock-types.js";
import { asTrackName } from "../id-types.js";
import type { TrackRedactSpan } from "./edits.js";
import type { SpreadPlan } from "../spread-edits.js";
import { partsBetween } from "../store/swap-parts.js";
import type { ResolvedProject } from "../types.js";
import { lanesForFinding, lanesLeft, withBands, type AppliedLane } from "./action-log.js";
import { delta, knownIssue } from "./delta.js";
import { findingIdOf, sameFinding, type FindingProbe } from "./finding-id.js";
import { notHeld, recordOfWrite, reversingRow, spreadRecordOf, type AppliedWrite } from "./recorded-row.js";
import { attributableLanes, buildActionRow, dedupeFindings, newActionId, reversalOf, type ActionEntry, type Maker, type ResolvedEntry, type Reversal } from "./resolved.js";
import { manualEntriesForEdits } from "./record-edit.js";
import { stampRun } from "./run-check.js";
import type { GapRef } from "./routes.js";
import { isWriteOf, type OpLabel } from "./write-request.js";

/** One edit of a write that was a list of them. */
export interface WritePart extends Pick<AppliedWrite, "pre" | "edits"> {
  op: string;
  comp: string;
}

export interface RecordedWrite extends AppliedWrite {
  op: OpLabel;
  /** when, as an ISO time */
  at: string;
  /** the composition the user was working in: a row belongs to it when nothing it changed names its own */
  comp?: string;
  spread?: SpreadPlan;
  /** the row this write reversed, and by which key */
  reversed?: ActionEntry;
  /** the rows an undo of several made for itself, one for each it reversed */
  rows?: ActionEntry[];
  via?: "undo" | "redo";
  /** it was a list of edits: the rows are each one's own (`rowsOfList`) */
  parts?: WritePart[];
  /** what was mended with it; it is then taken back by its parts (lib/store/swap-parts.ts), as a repair is */
  mended?: string[];
  /** who made it: each of its rows says so */
  maker?: Maker;
}

export const rowsForWrite = (w: RecordedWrite, findings?: Findings): ActionEntry[] => rowsOf(w, findings).map((r) => (w.maker ? { ...r, maker: w.maker } : r));
/** The rows of a list of edits, one run, the same as the command leaves when it saves the list itself; and the kinds of
 *  edit they do not hold. No finding is said to be cleared by one of them. */
export function rowsOfList(w: RecordedWrite, parts: readonly WritePart[], run: string): { rows: ActionEntry[]; left: string[] } {
  const each = parts.map((p) => ({ ...p, rows: manualEntriesForEdits(p.pre, p.edits, p) as ActionEntry[] }));
  const left = each.flatMap(({ edits, rows }) => notHeld(edits, { lanes: rows.flatMap((r) => r.applied ?? []), by: rows.length ? reversalOf(rows[0]) : undefined }));
  return { rows: stampRun(each.flatMap((p) => p.rows), w.pre, run).map((r) => (w.maker ? { ...r, maker: w.maker } : r)), left: [...new Set(left)] };
}
interface Findings { before: readonly Issue[]; after: readonly Issue[] }

/** A forward write is one row per finding it resolved, or one row with no finding when it resolved none
 *  (a trim, a drag). What it changed away from every finding it resolved is one more row, with no finding: the
 *  relint clears findings far from the edit too, and a write none of whose rows holds what it did could not be
 *  undone. `findings` missing (not linted, or the lint failed) counts as none: that row holds
 *  the write's whole record and is as reversible. A reversal is one row whatever findings came back. */
function rowsOf(w: RecordedWrite, findings?: Findings): ActionEntry[] {
  const { op, at, comp } = w;
  const { mended } = w;
  const sequence = w.pre.scope?.sequenceRefIds;
  const whole: Reversal | undefined = mended && { by: "edits", edits: [{ type: "swapParts", parts: partsBetween(w.after.doc, w.pre.doc) }] };
  if (w.rows) return w.rows.map((r) => (mended ? { ...r, mended } : r));
  if (w.reversed) return [reversingRow(w.reversed, w, { at, comp, sequence, via: w.via, by: whole, mended })];
  const { lanes, by } = recordOfWrite(op, w, whole ?? (w.spread && { by: "spread", plan: spreadRecordOf(w.spread, w.after) }));
  // What a space or a split changes is no recording's, so no finding it cleared can be told to be its own: a
  // longer pause alone moves which silences elsewhere are long for this composition.
  const ownsNone = isWriteOf(op, "space") || isWriteOf(op, "split");
  const resolved = findings && !ownsNone ? resolvedRows(findings.before, findings.after, { pre: w.pre, op, at, lanes, comp, sequence, by, mended }) : [];
  const rest = by || resolved.length === 0 ? lanes : lanesLeft(lanes, resolved.map(attributableLanes));
  const rows: ActionEntry[] = resolved.length > 0 && (by || rest.length === 0) ? resolved : [...resolved, buildActionRow({ op, at, lanes: rest, comp: rest.find((l) => l.comp)?.comp ?? comp, sequence, by, mended }, null)];
  return op === "silence-fillers" && !by ? rows.flatMap(eachSilence) : rows;
}

/** A row for each silence of one that has several, so that each word can be given back without the others. */
function eachSilence(row: ActionEntry): ActionEntry[] {
  const each = (attributableLanes(row) ?? []).flatMap((l) => l.bands.flatMap((b) => withBands(l, [b]) ?? []));
  return each.length < 2 ? [row] : each.map((applied) => ({ ...row, id: newActionId(), applied: [applied] }));
}

/** For each stretch of a track asked to be silenced, the row that gives it back. */
export function rowsOfSpans(project: ResolvedProject, spans: readonly TrackRedactSpan[], rows: readonly ActionEntry[]): (string | undefined)[] {
  return spans.map(({ track, s0, s1 }) => {
    const t = resolveTrack(project, track), name = "reason" in t ? undefined : (trackSpeakerName(project, t) ?? asTrackName(t.mediaRef.id)), mid = plus(s0, (s1 - s0) / 2);
    return rows.find((r) => (attributableLanes(r) ?? []).some((l) => l.track !== undefined && l.track === name && l.bands.some(([a, b]) => a <= mid && mid <= b)))?.id;
  });
}

/** For each gap asked to be trimmed, the row that gives it back. */
export const rowsOfGaps = (gaps: readonly GapRef[], rows: readonly ActionEntry[]): (string | undefined)[] =>
  gaps.map((g) => rows.find((r) => "rule" in r && r.rule === "tau-silence" && sameFinding(r as FindingProbe, { rule: "tau-silence", ...g }))?.id);

/** The findings that are gone, each with the part of the write that is its own. Matched by identity (raw
 *  clock), so a spread that moves everything after it does not read as all of it resolved. */
function resolvedRows(
  before: readonly Issue[],
  after: readonly Issue[],
  w: { pre: ResolvedProject; op: OpLabel; at: string; lanes: AppliedLane[]; comp?: string; sequence?: string[]; by?: Reversal; mended?: string[] },
): ResolvedEntry[] {
  // a row's composition is stored by name
  const names = new Map(w.pre.compositions.map((c) => [c.composition.id, cname(c)]));
  const nameOf = (id: string | undefined) => (id === undefined ? undefined : names.get(id));
  const gone = delta(before, after, knownIssue).gone.flatMap((i) => {
    const id = findingIdOf(i);
    if (!id) return []; // no place to show a row at
    const seq = seqSpanOf(i);
    const lanes = w.lanes.length > 0 ? lanesForFinding(w.lanes, { rule: id.rule, speaker: id.speaker, s0: id.s0, s1: id.s1, raw: id.raw, seq }) : undefined;
    return [buildActionRow({ op: w.op, at: w.at, lanes, comp: nameOf(compositionOf(i.subject)) ?? w.comp, sequence: w.sequence, by: w.by, mended: w.mended }, { ...id, message: findingText(i), said: i.message })];
  });
  return dedupeFindings(gone); // one pass can find the same thing twice (mirror rows)
}

/** The span a filler's cut takes, on the clock the applied bands are on. */
const seqSpanOf = ({ data: d }: Issue): [number, number] | undefined =>
  d && "seqStart" in d && "seqEnd" in d && typeof d.seqStart === "number" && typeof d.seqEnd === "number" ? [d.seqStart, d.seqEnd] : undefined;
