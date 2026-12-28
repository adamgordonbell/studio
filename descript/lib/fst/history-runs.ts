/**
 * history-runs.ts — which rows of the action log are one run in History, and what it is called.
 *
 *   in      the action log
 *   out     by run id: a command's run, or an undo of several edits
 *   not     the lines made of them (history-lines.ts, on the page)
 */
import { pushTo } from "../maps.js";
import { reversalOf, rowsById, type ActionEntry } from "./resolved.js";
import type { HistoryRow } from "./routes.js";

type Batch = NonNullable<HistoryRow["batch"]>;

/** What made a run: the command that says so, or, for one from before rows did, the word its edits' names start with. */
function madeBy(rows: readonly ActionEntry[]): string {
  const { maker, op } = rows[0];
  return typeof maker === "object" ? maker.command : op.split(/[\s:]/, 1)[0];
}

/** By run id. A command's: its rows say so, or, before rows did, one holds the text from before the run, which only a
 *  command's does. A write of the editor's can leave several rows too: each is something else, and stands by itself. */
export function batchesOf(log: readonly ActionEntry[]): Map<string, Batch> {
  const runs = new Map<string, ActionEntry[]>(), byId = rowsById(log), out = new Map<string, Batch>();
  for (const e of log) if (e.runStamp) pushTo(runs, e.runStamp.id, e);
  for (const [id, rows] of runs) {
    const command = rows.some((e) => typeof e.maker === "object" || e.runStamp?.pre), several = rows.length > 1 && rows.every((e) => e.reverts);
    if (!command && !several) continue;
    // an undo goes by what it undid, an undo of that as its being done again
    let first: ActionEntry | undefined = rows[0], back = 0;
    for (; first?.reverts; back++) first = byId.get(first.reverts);
    const of = first?.runStamp && first !== rows[0] ? runs.get(first.runStamp.id) : first && [first];
    out.set(id, { id, by: `${back === 0 ? "" : back % 2 ? "↩ " : "↪ "}${of ? madeBy(back === 0 ? rows : of) : "an edit"}`, of: rows.filter((e) => reversalOf(e).by !== "none").length || rows.length });
  }
  return out;
}
