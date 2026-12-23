/**
 * cli/live-edit.ts — how a command that edits a live project ends, once the edited project is in
 * hand: ask the store's save gate and print its verdict; on a dry run stop there, exit 1 if the
 * save would be refused; otherwise refuse (exit 1) or save, then write the History rows, carry the change
 * into the episode's files where the command does, and end with the receipt (lib/receipt.ts).
 */

import type { CommitNote } from "../lib/commit-note.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { followEpisode, type Carried } from "../lib/episode/follow.js";
import { notGivenBack } from "../lib/fst/gives-back.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { stampRun } from "../lib/fst/run-check.js";
import { carrySteps, heardChanges, type Receipt } from "../lib/receipt.js";
import type { ProjectStore } from "../lib/store/project-store.js";
import type { ResolvedProject } from "../lib/types.js";
import { newDrift, validateDrift, type NewDrift } from "../lib/validate-drift.js";
import { episodeOf } from "./open-episode.js";
import { sayReceipt } from "./say-receipt.js";
import { EXIT, type Exit } from "./exit.js";

/** The part of the store an ending uses. */
export type LiveStore = Pick<ProjectStore, "gate" | "preexisting" | "loaded" | "save" | "discard">;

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
  /** Its rows are kept only when undoing them gives everything back: for an edit whose steps are not all
   *  of a kind a row can hold, so that History never offers half an undo. */
  wholeOnly?: boolean;
  /** the way back where `descript revert` is not it */
  wayBack?: string;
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
 *  save would be refused), and so does an --apply that is refused (exit 1). */
export function gateLiveEdit(e: LiveEdit): boolean {
  const { store, projectId } = e;
  const findings = e.apply && e.forcePastGate ? null : store.gate(projectId, e.project, ...(e.oldFindingsOk ? [{ oldFindingsOk: true }] : []));
  const v = liveEditVerdict(e, findings, findings ? store.preexisting(projectId).length : 0);
  for (const l of v.lines) console.log(l);
  e.onVerdict?.(v.refused);
  if (v.ending === undefined) return true;
  store.discard(projectId);
  (e.apply ? console.error : console.log)(v.ending);
  if (v.exit) process.exit(v.exit);
  return false;
}

/** The save half: true when something was saved. */
export async function saveLiveEdit(e: LiveEdit): Promise<boolean> {
  if (e.nothing !== undefined) {
    e.store.discard(e.projectId);
    console.log(`\n${e.nothing}`);
    return false;
  }
  console.log(heading(e.step === undefined ? undefined : e.step + 1, "Saving live edit..."));
  const opts = { ...(e.forcePastGate === undefined ? {} : { force: e.forcePastGate }), ...(e.oldFindingsOk ? { oldFindingsOk: true } : {}), ...(e.note ? { note: e.note } : {}) };
  const before = loadedIn(e.store, e.projectId);
  const saved = await e.store.save(e.projectId, e.project, opts);
  afterSave(e, before, saved);
  return true;
}

type Loaded = ReturnType<ProjectStore["loaded"]>;

/** The project a save is about to write over, for its receipt; a copy that cannot be made stops nothing. */
export function loadedIn(store: Pick<ProjectStore, "loaded">, projectId: string): Loaded | Error {
  try {
    return store.loaded(projectId);
  } catch (err) {
    return err as Error;
  }
}

/** What comes after a save: the rows, the episode's files, the receipt. The edit is saved by now, so
 *  nothing here fails it. */
export function afterSave(e: Pick<LiveEdit, "projectId" | "project" | "history" | "wholeOnly" | "wayBack" | "follow">, before: Loaded | Error, saved: { headRef: string }): void {
  const { projectId } = e;
  let rows = rowsOfParts(e.history ?? []);
  let left: string[] = [];
  const forward = rows.filter((r) => !r.reverts);
  try {
    if (before instanceof Error) throw before;
    // one command is one run, unless it said otherwise
    stampRun(forward.filter((r) => !r.runStamp), before.project);
    if (forward.length || !rows.length) left = notGivenBack(before.project, e.project, forward);
  } catch (err) {
    left = [`that could not be checked (${(err as Error).message})`];
  }
  if (e.wholeOnly && left.length) rows = [];
  const lost = recordRows(projectId, rows);
  const carried = e.follow && followEpisode(e.follow.dataToml, e.follow.inStep);
  try {
    if (before instanceof Error) throw before;
    sayReceipt(directReceipt(e, before, saved, { rows, left, lost, carried }));
  } catch (err) {
    console.warn(`   (the edit is saved, but its receipt could not be worked out: ${(err as Error).message})`);
  }
}

function directReceipt(e: Pick<LiveEdit, "projectId" | "project" | "wayBack">, before: Loaded, saved: { headRef: string }, did: { rows: ActionEntry[]; left: string[]; lost?: string; carried?: Carried }): Receipt {
  const { projectId: id, wayBack = "the pre-save backup named above has the project as it was" } = e;
  const { rows, left, lost, carried } = did;
  const heard = heardChanges(before.project, resolveProject(structuredClone(e.project.doc)));
  const runs = [...new Set(rows.flatMap((r) => (r.runStamp && !r.reverts ? [r.runStamp.id] : [])))];
  const revert = `descript revert ${id} --run ${runs.map((r) => r.slice(0, 8)).join(",")} --apply`;
  return {
    project: { id, name: before.name },
    head: { before: before.headRef, after: saved.headRef },
    saved: true,
    runs: lost ? [] : runs,
    heard,
    then: carrySteps(heard, episodeOf(id), carried),
    ...(lost ? { noUndo: `its History rows were not recorded (${lost}); ${wayBack}` }
      : !runs.length ? { noUndo: rows.length ? wayBack : `not in History, so \`descript revert\` does not know it (${left.join("; ")}); ${wayBack}` }
      : left.length ? { noUndo: `\`${revert}\` takes back only part of it (${left.join("; ")}); ${wayBack}` }
      : { undo: revert }),
  };
}

/** Gate, then save. True when something was saved; false after a clean dry run or when there was
 *  nothing to save. A refusal exits 1. */
export async function finishLiveEdit(e: LiveEdit): Promise<boolean> {
  return gateLiveEdit(e) && (await saveLiveEdit(e));
}

/** What an edit of transcript words did to the clips whose text does not match their words.
 *  `lines` are printed, `refusals` stop the save. */
export function driftVerdict({ fresh, carried }: NewDrift): { lines: string[]; refusals: string[] } {
  const lines = carried.length ? [`⚠ ${carried.length} text/alignment drift issue(s) were in the project already; left as they are. e.g. ${carried[0]}`] : [];
  if (fresh.length === 0) return { lines: [...lines, "No new text/alignment drift after the roll-up."], refusals: [] };
  return { lines: [...lines, ...fresh.slice(0, 6).map((d) => `✗ ${d}`)], refusals: [`${fresh.length} new text/alignment drift issue(s) after the roll-up (--force does not save past these)`] };
}

/** How a command that writes transcript words ends (replace-sequence-transcript, carry-transcript,
 *  insert-words, repair-timings): new drift is refused whatever the flags; then `finishLiveEdit`,
 *  where --force saves past the gate and what the project already had does not stop the save.
 *  `before` is the project the edits were applied to. */
export async function finishWordsEdit(e: Pick<LiveEdit, "store" | "projectId" | "project" | "apply" | "toSave"> & { before: ResolvedProject; force: boolean }): Promise<boolean> {
  const { before, force, ...edit } = e;
  const { lines, refusals } = driftVerdict(newDrift(validateDrift(before), validateDrift(e.project)));
  for (const l of lines) console.log(l);
  return finishLiveEdit({ ...edit, refusals, forcePastGate: force, oldFindingsOk: true });
}

/** The rows of each part. A step whose rows cannot be worked out is a warning: the edit is saved. */
function rowsOfParts(parts: HistoryPart[]): ActionEntry[] {
  return parts.flatMap((p) => {
    try {
      return p.rows();
    } catch (e) {
      console.warn(`   (history: the edit is saved, but its rows for ${p.what} could not be worked out: ${(e as Error).message})`);
      return [];
    }
  });
}

/** Write a saved edit's rows to the action log (FST's History, `descript revert`). A log that cannot be
 *  written is a warning, and is given back as the reason. */
function recordRows(projectId: string, rows: ActionEntry[]): string | undefined {
  if (rows.length === 0) return undefined;
  try {
    addResolved(projectId, rows);
    console.log(`   Recorded ${rows.length} History ${rows.length === 1 ? "row" : "rows"}.`);
    return undefined;
  } catch (e) {
    console.warn(`   (history: the edit is saved, but its ${rows.length} row(s) could not be recorded: ${(e as Error).message})`);
    return (e as Error).message;
  }
}

export const recordHistory = (projectId: string, parts: HistoryPart[]): void => void recordRows(projectId, rowsOfParts(parts));
