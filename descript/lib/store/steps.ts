/**
 * steps.ts — the writes that made a document, for a command that will say what it did (cli/live-edit.ts).
 *
 *   in      every `applyEdits` once `keepSteps` was called: the project it was given, its edits, its result
 *   out     the writes from the document that was opened to a given one, oldest first
 *   owns    that the list is the engine's own, so no command keeps one or can leave a write out
 *   not     a change made to a document by other means: the command that makes one says it (`LiveEdit.inPlace`)
 *
 * Off until asked for: the editor server lives for days, and every write's project would live as long.
 */
import type { AppliedWrite } from "../fst/recorded-row.js";
import type { DescriptDocument } from "../types.js";

const madeBy = new WeakMap<DescriptDocument, AppliedWrite>();
let kept = false;
/** Called where a command loads a project (lib/store/project-store.ts). */
export const keepSteps = (): void => void (kept = true);
export function noteStep(w: AppliedWrite): void {
  // a write of nothing gives back the document it was given: kept, it would hide the write that made that one, and
  // be its own predecessor for ever
  if (kept && w.after.doc !== w.pre.doc) madeBy.set(w.after.doc, w);
}

/** The writes from `from` to `to`; null when the engine did not make the one of the other. */
export function stepsBetween(from: DescriptDocument, to: DescriptDocument): AppliedWrite[] | null {
  const steps: AppliedWrite[] = [];
  let at = to;
  while (at !== from) {
    const w = madeBy.get(at);
    if (!w) return null;
    if (w.edits.length) steps.unshift(w);
    at = w.pre.doc;
  }
  return steps;
}
