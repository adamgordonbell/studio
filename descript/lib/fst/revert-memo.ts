/**
 * revert-memo.ts — the plan that reverses a row, worked out once per document.
 *
 * `/lint` and `/history` ask whether every row can be reversed, on every call; `avail` asks for the plans
 * of undo and redo after every write and on every poll, and the undo that follows asks again. A plan is
 * pure in the project and the row, so it is kept with the project, which a new head replaces.
 */
import type { ResolvedProject } from "../types.js";
import { computeEditorRevert, type EditorRevertPlan } from "./editor-revert.js";
import type { ActionEntry } from "./resolved.js";
import { computeRevert, type RevertPlan } from "./revert.js";

function perProject<T>(): (project: ResolvedProject, key: string | undefined, plan: () => T) => T {
  const kept = new WeakMap<ResolvedProject, Map<string, T>>();
  return (project, key, plan) => {
    if (key === undefined) return plan(); // a row with no id: from before the log recorded what a write did
    const of = kept.get(project) ?? new Map<string, T>();
    kept.set(project, of);
    const had = of.get(key);
    if (had !== undefined) return had;
    const made = plan();
    of.set(key, made);
    return made;
  };
}

const reverts = perProject<RevertPlan>();
const editorReverts = perProject<EditorRevertPlan>();

/** `computeRevert`, remembered: whether the row can be reversed, for display. */
export const revertPlanOf = (project: ResolvedProject, row: ActionEntry): RevertPlan => reverts(project, row.id, () => computeRevert(project, row));

/** `computeEditorRevert`, remembered: what ⌘Z, ⌘⇧Z and ↩ apply. The joins read the log, and a row is
 *  appended to it after the head moves, so its length is part of the key. */
export const editorRevertPlanOf = (project: ResolvedProject, row: ActionEntry, log: ActionEntry[]): EditorRevertPlan =>
  editorReverts(project, row.id && `${row.id}:${log.length}`, () => computeEditorRevert(project, row, log));
