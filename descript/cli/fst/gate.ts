/**
 * gate.ts — the return gate (lib/episode/return-gate.ts) on the project as it was opened: is the stored
 * sequence text still our roll-up, and if not, did the app re-roll it?
 *
 * In: the opened session, the commit log, and a way to write. Out: the verdict on every view of the session,
 * and the reset written when the app re-rolled the text. Owns nothing. Must not know requests.
 */
import { fillIn } from "../../lib/command-line.js";
import type { FstBackend } from "../fst-backend.js";
import type { GateState, Session, View } from "./session.js";
import { returnGateOn, returnGateRows } from "../../lib/episode/return-gate.js";
import { returnLogState, type ReturnLogState } from "../../lib/episode/rollup-version.js";
import type { ActionEntry } from "../../lib/fst/resolved.js";
import type { Edit } from "../../lib/store/types.js";
import type { ResolvedProject } from "../../lib/types.js";

const note = (message: string): GateState => ({ block: null, notice: { id: "return-gate", message } });

/** The verdict, with a reset named and not made. `notDone` says why. */
function verdictOn(project: ResolvedProject, log: ReturnLogState | "unreadable", full: boolean, notDone: string, projectId: string) {
  const { verdict, reset } = returnGateOn(project, log, { full });
  const v = { ...verdict, message: fillIn(verdict.message, { project: projectId }) };
  const blocks = v.action === "stop" || v.action === "alarm";
  const state: GateState = blocks
    ? { block: { action: v.action as "stop" | "alarm", message: v.message }, notice: null }
    : v.action === "proceed"
      ? { block: null, notice: null }
      : note(v.action === "reset" ? `${v.message} ${notDone}` : v.message);
  return { state, message: v.message, quiet: v.action === "proceed", reset: v.action === "reset" ? (reset?.steps ?? []) : [] };
}

/** Judge a session just opened, and make the reset it asks for in the view it was opened in. Another twin may
 *  sit on an older roll-up, or be the one the app re-rolled: it is judged when it is first worked in, and a
 *  reset there is named only. */
export async function gateOnLoad(
  s: Session,
  o: {
    backend: Pick<FstBackend, "commitLog">;
    full: boolean;
    /** null on a read-only server */
    write: ((view: View, op: "return-gate", steps: Edit[][], rows: ActionEntry[]) => void) | null;
    /** after a reset: does the episode's chain still hold */
    after: (s: Session) => void;
  },
): Promise<void> {
  const t0 = Date.now();
  let raw;
  try {
    raw = await o.backend.commitLog(s.projectId);
  } catch (e) {
    console.warn(`   (return gate: the commit log could not be read: ${(e as Error).message})`);
  }
  if (raw === null) return; // offline: no log, no gate
  const log = raw ? returnLogState(raw) : "unreadable";
  s.judge = (project) => verdictOn(project, log, o.full, "Not done on a change of composition: reload the project to apply it.", s.projectId).state;
  const { view } = s.shown;
  const t1 = Date.now();
  const v = verdictOn(view.project, log, o.full, "Not done: this server is read-only (--allow-write does it on load).", s.projectId);
  console.log(`   ⏱ return gate: commit log ${t1 - t0}ms · compare ${Date.now() - t1}ms`);
  view.gate = v.state;
  if (v.quiet) return;
  console.log(`   ${v.message.split("\n").join("\n   ")}`);
  if (v.reset.length === 0) {
    if (v.state.notice) view.gate = note(v.message);
    return;
  }
  if (!o.write) return;
  o.write(view, "return-gate", v.reset.map((st) => st.edits), returnGateRows(v.reset));
  o.after(s);
  view.gate = note(v.message);
}
