/**
 * cli/live-edit.ts — how a command that edits a live project ends, once the edited project is in
 * hand: ask the store's save gate and print its verdict; on a dry run stop there, exit 1 if the
 * save would be refused; otherwise refuse (exit 1) or save, then write the History rows, carry the change
 * into the episode's files where the command does, and end with the receipt (lib/receipt.ts).
 */

import type { CommitNote } from "../lib/commit-note.js";
import { followEpisode } from "../lib/episode/follow.js";
import { didOf, together, type Did } from "../lib/fst/did.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { notHeld, noWayBack, type AppliedWrite } from "../lib/fst/recorded-row.js";
import { addResolved, newActionId, reversalOf, type ActionEntry, type RowsOf } from "../lib/fst/resolved.js";
import { describeSelfCheck, selfCheckRun, stampRun } from "../lib/fst/run-check.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { carrySteps, receiptOf } from "../lib/receipt.js";
import { getOrMake } from "../lib/maps.js";
import type { ProjectStore } from "../lib/store/project-store.js";
import { stepsBetween } from "../lib/store/steps.js";
import type { Edit } from "../lib/store/types.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { notBefore } from "../lib/no-new.js";
import { textProblems, type TextProblem } from "../lib/checked-clips.js";
import { EXIT, type Exit } from "./exit.js";
import { asJson, runningCommand } from "./flags.js";
import { episodeOf } from "./open-episode.js";
import { sayReceipt } from "./say-receipt.js";

/** The part of the store an ending uses. */
export type LiveStore = Pick<ProjectStore, "gate" | "unblock" | "preexisting" | "loaded" | "save" | "discard">;

/** One step of an edit, as History is to hold it: its rows are worked out from its edits after the save,
 *  or are given ready made. */
export type HistoryPart = {
  op: string;
  comp?: string;
  pre: ResolvedProject;
  /** parts with one name are undone together; left out, all of the command is one run */
  run?: string;
} & ({ edits: Edit[]; rows?: undefined; rowsAs?: RowsOf } | { edits?: undefined; rows: () => ActionEntry[] });

export interface LiveEdit {
  store: LiveStore;
  projectId: string;
  /** the project as edited, in memory */
  project: ResolvedProject;
  /** false = a dry run */
  apply: boolean;
  /** what makes the command save, for a dry run's last line */
  toSave?: string;
  /** the gate's number among the steps the command prints; the save is the next one */
  step?: number;
  /** Given only by a command whose `--force` saves past the save gate, as whether it was passed.
   *  Most commands' --force does not, and they leave this out. Never bypasses `refusals`. */
  forcePastGate?: boolean;
  /** Findings the project already had do not stop the save, a doubled id among them. Only for an
   *  edit that names no clip by its id, or that repairs those ids (SaveLintOptions, lib/lint). */
  oldFindingsOk?: boolean;
  /** the command's own reasons not to save, beside the gate's */
  refusals?: string[];
  /** printed when an --apply is refused: what state that leaves */
  refusedNote?: string;
  /** called with the verdict before anything ends: is the save refused? */
  onVerdict?: (refused: boolean) => void;
  /** set when the edit changes nothing: said in place of saving */
  nothing?: string;
  note?: CommitNote;
  history?: HistoryPart[];
  /** Its rows are kept only when undoing them gives everything back: for an edit whose steps are not all
   *  of a kind a row can hold, so that History never offers half an undo. */
  wholeOnly?: boolean;
  /** what it did, by a command that changes the document itself and not through edits */
  inPlace?: string[];
  /** what was asked for and is not in it, each with the reason */
  notDone?: string[];
  /** what it worked out, for a caller that reads JSON */
  table?: unknown;
  /** why no undo is named, and the way back where `descript revert` is not it */
  noUndo?: string;
  wayBack?: string;
  /** said by a command that goes through the editor when that has the project open */
  way?: "direct";
  /** the episode whose files follow the save, and the compositions whose drafts said what they play */
  follow?: { dataToml: string; inStep: string[] };
}

const heading = (step: number | undefined, text: string) => `\n${step === undefined ? "" : `${step}. `}${text}`;

/** What `plan` makes, or its reason why not, printed, and exit 1. */
export function orRefuse<T>(plan: () => T): T {
  try {
    return plan();
  } catch (e) {
    console.error(`   Refused: ${(e as Error).message}`);
    process.exit(EXIT.refused);
  }
}

/** What the save gate and the command's own refusals come to. */
export interface Verdict {
  /** the gate's findings and the refusals, as printed */
  lines: string[];
  refused: boolean;
  /** the last line of a run that ends here, on stderr for an --apply; undefined when the save goes on */
  ending?: string;
  exit: Exit;
}

/** The verdict on an edit. `findings` is what the save gate found, null when it was not asked (a
 *  forced save, which prints them itself); `preexisting` counts the structural errors the project
 *  already had. Refused = any refusal of the command's own, or a finding that no --force goes past.
 *  Knows nothing of the store or the project; prints nothing and ends nothing. */
export function liveEditVerdict(e: Pick<LiveEdit, "apply" | "toSave" | "step" | "forcePastGate" | "refusals" | "refusedNote">, findings: string[] | null, preexisting: number): Verdict {
  const { forcePastGate = false, refusals = [] } = e;
  const lines: string[] = [];
  if (findings) {
    lines.push(heading(e.step, "Save gate..."));
    if (preexisting > 0) lines.push(`   note: ${preexisting} structural error(s) were already in the project before this edit (not counted)`);
    if (findings.length === 0) lines.push("   clean: no new structural errors, no new text drift, nothing from the save gate's lint rules");
    else lines.push(`   ✗ ${findings.length} finding(s): ${forcePastGate ? "--force saves past them" : "the save is refused"}`, ...findings.map((f) => `     ${f}`));
  }
  lines.push(...refusals.map((r) => `   ✗ ${r}`));
  const gateFailed = !!findings?.length && !forcePastGate;
  const refused = refusals.length > 0 || gateFailed;
  const exit = refused ? EXIT.refused : EXIT.done;
  if (!e.apply) return { lines, refused, exit, ending: `\n(dry run: nothing saved${refused ? ", and the save would be refused (above)" : `; ${e.toSave ?? "pass --apply to save"}`})` };
  if (!refused) return { lines, refused, exit };
  return { lines, refused, exit, ending: `\nNot saved: ${[...(gateFailed ? ["the save gate failed"] : []), ...refusals].join("; ")}.${e.refusedNote ? ` ${e.refusedNote}` : ""}` };
}

/** The gate half: true when an --apply may go on. A dry run ends here (false; exit 1 when the
 *  save would be refused), and so does an --apply that is refused (exit 1); with --json, with what it
 *  would have done. */
export function gateLiveEdit(e: LiveEdit): boolean {
  const { store, projectId } = e;
  const findings = e.apply && e.forcePastGate ? null : store.gate(projectId, e.project, ...(e.oldFindingsOk ? [{ oldFindingsOk: true }] : []));
  const v = liveEditVerdict(e, findings, findings ? store.preexisting(projectId).length : 0);
  for (const l of v.lines) console.log(l);
  if (findings?.length && !e.forcePastGate && !e.oldFindingsOk) for (const l of store.unblock(projectId)) console.log(`   ${l}`);
  e.onVerdict?.(v.refused);
  if (v.ending === undefined) return true;
  sayPlan(e, v.refused ? [...(e.forcePastGate ? [] : (findings ?? [])), ...(e.refusals ?? [])] : []);
  store.discard(projectId);
  (e.apply ? console.error : console.log)(v.ending);
  if (v.exit) process.exit(v.exit);
  return false;
}

/** The receipt of an edit that is not saved, for a caller that reads JSON. */
function sayPlan(e: LiveEdit, refused: string[]): void {
  if (!asJson()) return;
  const { doc, name, headRef } = e.store.loaded(e.projectId);
  const did = e.nothing === undefined ? didInSteps(e, doc).did : { heard: [], also: [] };
  const carried = carrySteps(did.heard, episodeOf(e.projectId));
  sayReceipt({ applied: false, project: { id: e.projectId, name }, head: { before: headRef, after: headRef }, saved: false, runs: [], ...did, ...(refused.length ? { refused } : {}), ...(e.notDone?.length ? { notDone: e.notDone } : {}), ...(e.table === undefined ? {} : { table: e.table }), then: carried });
}

/** The save half: true when something was saved. */
export async function saveLiveEdit(e: LiveEdit): Promise<boolean> {
  if (e.nothing !== undefined) {
    sayPlan(e, []);
    e.store.discard(e.projectId);
    console.log(`\n${e.nothing}`);
    return false;
  }
  console.log(heading(e.step === undefined ? undefined : e.step + 1, "Saving live edit..."));
  const opts = { ...(e.forcePastGate === undefined ? {} : { force: e.forcePastGate }), ...(e.oldFindingsOk ? { oldFindingsOk: true } : {}), ...(e.note ? { note: e.note } : {}) };
  const before = e.store.loaded(e.projectId);
  const saved = await e.store.save(e.projectId, e.project, opts);
  afterSave(e, before, saved);
  return true;
}

type Saved = Pick<LiveEdit, "projectId" | "project" | "history" | "wholeOnly" | "inPlace" | "notDone" | "noUndo" | "wayBack" | "way" | "follow" | "table">;

/** What the edits from `from` to the edited project did, and those edits. */
function didInSteps(e: Pick<LiveEdit, "project" | "inPlace">, from: DescriptDocument): { did: Did; steps: AppliedWrite[] } {
  const steps = stepsBetween(from, e.project.doc);
  const { heard, also } = together((steps ?? []).map(didOf));
  return { steps: steps ?? [], did: { heard, also: [...also, ...(e.inPlace ?? (steps ? [] : ["what changed is not listed here: it was not made by edits"]))] } };
}

/** What comes after a save: the rows, the episode's files, the receipt. The edit is saved by now, so
 *  nothing here fails it. */
export function afterSave(e: Saved, before: ReturnType<ProjectStore["loaded"]>, saved: { headRef: string }): void {
  const { projectId } = e;
  const { rows, left, edits } = rowsOfParts(e.history ?? []);
  const half = e.wholeOnly && rows.length ? (left.length ? `no row holds ${left.join(", ")}` : notWhollyUndone(e.project, rows)) : undefined;
  const kept = half ? [] : rows;
  const lost = recordRows(projectId, kept);
  const carried = e.follow && followEpisode(e.follow.dataToml, e.follow.inStep, asJson());
  try {
    const { did, steps } = didInSteps(e, before.doc);
    if (e.history && !e.history.some((p) => p.rows)) left.push(...steps.filter((s) => !edits.includes(s.edits)).flatMap((s) => s.edits.map((x) => x.type)));
    if (e.inPlace) left.push("what it changed besides");
    const runs = lost ? [] : [...new Set(kept.flatMap((r) => (r.runStamp && !r.reverts ? [r.runStamp.id] : [])))];
    const noUndo = e.noUndo ?? (lost ? `its History rows were not recorded (${lost})` : half ? `not in History (${half})` : runs.length ? noWayBack(kept) : undefined);
    const wayBack = e.wayBack ?? (e.noUndo ? undefined : "the pre-save backup named above has the project as it was");
    sayReceipt(receiptOf({
      project: { id: projectId, name: before.name }, head: { before: before.headRef, after: saved.headRef }, saved: true, ...(e.way ? { way: e.way } : {}), ...(e.table === undefined ? {} : { table: e.table }),
      runs, did, left: [...new Set(left)], noUndo, wayBack, notDone: e.notDone, then: carrySteps(did.heard, episodeOf(projectId), carried),
    }));
  } catch (err) {
    console.warn(`   (the edit is saved, but its receipt could not be worked out: ${(err as Error).message})`);
  }
}

/** Undone in memory, do the rows give the text and the clips back? Why not. */
export function notWhollyUndone(after: ResolvedProject, rows: ActionEntry[]): string | undefined {
  const { project, done, refused } = undoRows(after, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  if (refused.length) return [...new Set(refused.map((r) => r.why))].join("; ");
  const check = selfCheckRun(project, [...rows, ...done.map((d) => d.entry)], rows[0].runStamp?.id ?? "");
  return check.status === "ok" ? undefined : describeSelfCheck(check);
}

/** Gate, then save. True when something was saved; false after a clean dry run or when there was
 *  nothing to save. A refusal exits 1. */
export async function finishLiveEdit(e: LiveEdit): Promise<boolean> {
  return gateLiveEdit(e) && (await saveLiveEdit(e));
}

/** What an edit of transcript words did to the clips whose text does not match their words.
 *  `lines` are printed, `refusals` stop the save. */
export function driftVerdict(before: readonly TextProblem[], after: readonly TextProblem[]): { lines: string[]; refusals: string[] } {
  const fresh = notBefore(after, before, (p) => p), carried = after.filter((p) => !fresh.includes(p));
  const lines = carried.length ? [`⚠ ${carried.length} text/alignment drift issue(s) were in the project already; left as they are. e.g. ${carried[0].message}`] : [];
  if (fresh.length === 0) return { lines: [...lines, "No new text/alignment drift after the roll-up."], refusals: [] };
  return { lines: [...lines, ...fresh.slice(0, 6).map((d) => `✗ ${d.message}`)], refusals: [`${fresh.length} new text/alignment drift issue(s) after the roll-up (--force does not save past these)`] };
}

/** How a command that writes transcript words ends (replace-sequence-transcript, carry-transcript,
 *  insert-words, repair-timings): new drift is refused whatever the flags; then `finishLiveEdit`,
 *  where --force saves past the gate and what the project already had does not stop the save.
 *  `before` is the project the edits were applied to. Labels its words made old are made again when that is
 *  quick (`labelsAfterWords`). */
export async function finishWordsEdit(e: Pick<LiveEdit, "store" | "projectId" | "project" | "apply" | "toSave"> & { before: ResolvedProject; force: boolean }): Promise<boolean> {
  const { before, force, ...edit } = e;
  const { lines, refusals } = driftVerdict(textProblems(before.doc), textProblems(e.project.doc));
  for (const l of lines) console.log(l);
  const saved = await finishLiveEdit({ ...edit, refusals, forcePastGate: force, oldFindingsOk: true });
  if (saved) await (await import("./ensure-labels.js")).labelsAfterWords(e.project, e.projectId);
  return saved;
}

/** The rows of each part, `left`: the kinds of edit they do not hold, and the edits they were made from. A
 *  step whose rows cannot be worked out is a warning: the edit is saved. */
export function rowsOfParts(parts: HistoryPart[]): { rows: ActionEntry[]; left: string[]; edits: Edit[][] } {
  const left: string[] = [], runs = new Map<string, { pre: ResolvedProject; rows: ActionEntry[] }>();
  for (const p of parts) {
    let rows: ActionEntry[] = [];
    try {
      rows = p.rows ? p.rows() : manualEntriesForEdits(p.pre, p.edits, { op: p.op, comp: p.comp, ...(p.rowsAs ? { rowsAs: p.rowsAs } : {}) });
      if (p.edits) left.push(...notHeld(p.edits, { lanes: rows.flatMap((r) => r.applied ?? []), by: rows.length ? reversalOf(rows[0]) : undefined }));
    } catch (e) {
      console.warn(`   (history: the edit is saved, but its rows for ${p.op} could not be worked out: ${(e as Error).message})`);
      left.push(p.op);
    }
    getOrMake(runs, p.run ?? "", () => ({ pre: p.pre, rows: [] })).rows.push(...rows);
  }
  for (const { pre, rows } of runs.values()) {
    const back = rows.filter((r) => r.reverts), id = newActionId();
    if (back.length > 1) for (const r of back) r.runStamp = { id }; // one line in History, as the run it undoes
    try {
      stampRun(rows.filter((r) => !r.reverts), pre);
    } catch (e) {
      console.warn(`   (history: the edit is saved, but its rows could not be made one run: ${(e as Error).message})`);
    }
  }
  return { rows: [...runs.values()].flatMap((r) => r.rows), left: [...new Set(left)], edits: parts.flatMap((p) => (p.edits ? [p.edits] : [])) };
}

/** The rows a command records say that it made them: ⌘Z in the editor passes them over. */
export function byCommand(rows: ActionEntry[]): ActionEntry[] {
  const command = runningCommand()?.name ?? "a command";
  return rows.map((r) => ({ ...r, maker: { command } }));
}

/** Write a saved edit's rows to the action log (FST's History, `descript revert`). A log that cannot be
 *  written is a warning, and is given back as the reason. */
export function recordRows(projectId: string, rows: ActionEntry[]): string | undefined {
  if (rows.length === 0) return undefined;
  try {
    addResolved(projectId, byCommand(rows));
    console.log(`   Recorded ${rows.length} History ${rows.length === 1 ? "row" : "rows"}.`);
    return undefined;
  } catch (e) {
    console.warn(`   (history: the edit is saved, but its ${rows.length} row(s) could not be recorded: ${(e as Error).message})`);
    return (e as Error).message;
  }
}
