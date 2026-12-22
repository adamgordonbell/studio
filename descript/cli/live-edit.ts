/**
 * cli/live-edit.ts — how a command that edits a live project ends, once the edited project is in
 * hand: ask the store's save gate and print its verdict; on a dry run stop there, exit 1 if the
 * save would be refused; otherwise refuse (exit 1) or save, then write the History rows.
 */

import type { CommitNote } from "../lib/commit-note.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import type { ProjectStore } from "../lib/store/project-store.js";
import type { ResolvedProject } from "../lib/types.js";

/** The part of the store an ending uses. */
export type LiveStore = Pick<ProjectStore, "gate" | "preexisting" | "save" | "discard">;

/** The History rows of one step of an edit, worked out only after the save. */
export interface HistoryPart {
  /** the step, for the warning when its rows cannot be worked out */
  what: string;
  rows: () => ActionEntry[];
}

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
}

const heading = (step: number | undefined, text: string) => console.log(`\n${step === undefined ? "" : `${step}. `}${text}`);

/** The gate half: true when an --apply may go on. A dry run ends here (false; exit 1 when the
 *  save would be refused), and so does an --apply that is refused (exit 1). */
export function gateLiveEdit(e: LiveEdit): boolean {
  const { store, projectId, forcePastGate = false, refusals = [] } = e;
  // a forced save prints what the gate finds itself
  const askGate = !(e.apply && forcePastGate);
  const findings = askGate ? store.gate(projectId, e.project, ...(e.oldFindingsOk ? [{ oldFindingsOk: true }] : [])) : [];
  if (askGate) {
    heading(e.step, "Save gate...");
    const old = store.preexisting(projectId).length;
    if (old > 0) console.log(`   note: ${old} structural error(s) were already in the project before this edit (not counted)`);
    if (findings.length === 0) console.log("   clean: no new structural errors, no new text drift, nothing from the save gate's lint rules");
    else {
      console.log(`   ✗ ${findings.length} finding(s): ${forcePastGate ? "--force saves past them" : "the save is refused"}`);
      for (const f of findings) console.log(`     ${f}`);
    }
  }
  for (const r of refusals) console.log(`   ✗ ${r}`);
  const refused = refusals.length > 0 || (findings.length > 0 && !forcePastGate);
  e.onVerdict?.(refused);

  if (!e.apply) {
    store.discard(projectId);
    console.log(`\n(dry run: nothing saved${refused ? ", and the save would be refused (above)" : `; ${e.toSave ?? "pass --apply to save"}`})`);
    if (refused) process.exit(1);
    return false;
  }
  if (refused) {
    store.discard(projectId);
    console.error(`\nNot saved: ${[...(findings.length ? ["the save gate failed"] : []), ...refusals].join("; ")}.${e.refusedNote ? ` ${e.refusedNote}` : ""}`);
    process.exit(1);
  }
  return true;
}

/** The save half: true when something was saved. */
export async function saveLiveEdit(e: LiveEdit): Promise<boolean> {
  if (e.nothing !== undefined) {
    e.store.discard(e.projectId);
    console.log(`\n${e.nothing}`);
    return false;
  }
  heading(e.step === undefined ? undefined : e.step + 1, "Saving live edit...");
  const opts = { ...(e.forcePastGate === undefined ? {} : { force: e.forcePastGate }), ...(e.oldFindingsOk ? { oldFindingsOk: true } : {}), ...(e.note ? { note: e.note } : {}) };
  await e.store.save(e.projectId, e.project, opts);
  recordHistory(e.projectId, e.history ?? []);
  return true;
}

/** Gate, then save. True when something was saved; false after a clean dry run or when there was
 *  nothing to save. A refusal exits 1. */
export async function finishLiveEdit(e: LiveEdit): Promise<boolean> {
  return gateLiveEdit(e) && (await saveLiveEdit(e));
}

/** Write a saved edit's rows to the action log (FST's History, `descript revert`). The edit is
 *  saved by now, so nothing here fails it: a step whose rows cannot be worked out, or a log that
 *  cannot be written, is a warning. */
export function recordHistory(projectId: string, parts: HistoryPart[]): void {
  const rows: ActionEntry[] = [];
  for (const p of parts) {
    try {
      rows.push(...p.rows());
    } catch (e) {
      console.warn(`   (history: the edit is saved, but its rows for ${p.what} could not be worked out: ${(e as Error).message})`);
    }
  }
  if (rows.length === 0) return;
  try {
    addResolved(projectId, rows);
    console.log(`   Recorded ${rows.length} History ${rows.length === 1 ? "row" : "rows"}.`);
  } catch (e) {
    console.warn(`   (history: the edit is saved, but its ${rows.length} row(s) could not be recorded: ${(e as Error).message})`);
  }
}
