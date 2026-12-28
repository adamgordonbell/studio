/**
 * avail.ts — what ⌘Z and ⌘⇧Z can reach, with the edits they would make.
 *
 * In: the open project, its action log and the head's number. Out: `EditAvail`. Read off the log, as the
 * undo itself is, so a button is lit exactly when the key does something, also after a restart.
 *
 * The plan is a prediction: the client applies it at once and sends the head it applied it on, and the
 * server works the undo out again. It is made on the present head and useless on any other (`planSeq`),
 * unlike the stored inverse lib/fst/revert.ts warns about. The client cannot make it itself: the revert
 * reads files.
 */
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import { editAvailability, newestRedoable, newestUndoable, undoneWith, type ActionEntry } from "./resolved.js";
import { editorRevertPlanOf } from "./revert-memo.js";
import type { EditAvail } from "./routes.js";

/** A longer plan is left out, and that undo asks the server. It goes out after every write, and a revert is
 *  a few clips; a spread's is not. */
const PLAN_MAX_BYTES = 256 * 1024;

export function availOf(project: ResolvedProject, log: ActionEntry[], seq: number): EditAvail {
  const planFor = (target: ActionEntry | undefined): Edit[] | undefined => {
    if (!target) return undefined;
    if (undoneWith(log, target).length > 1) return undefined; // several edits, one on another: the key asks
    if (/^(?:revert:)*repair$/.test(target.op)) return undefined; // the page asks for the document after it, and with it the notice of what stops a save
    try {
      const p = editorRevertPlanOf(project, target, log);
      return p.ok && JSON.stringify(p.edits).length <= PLAN_MAX_BYTES ? p.edits : undefined; // refused: the key asks, and is told why
    } catch {
      return undefined;
    }
  };
  const can = editAvailability(log);
  const undoPlan = can.undo ? planFor(newestUndoable(log)) : undefined;
  const redoPlan = can.redo ? planFor(newestRedoable(log)) : undefined;
  return { ...can, ...(undoPlan ? { undoPlan } : {}), ...(redoPlan ? { redoPlan } : {}), planSeq: seq };
}
