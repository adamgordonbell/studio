/**
 * history-lines.ts — the History list as it is shown: what one command did is one line, and so is an undo of several
 * edits; anything else is a line of its own. On the page.
 *
 *   in      the list's rows, each with the run it is of (history-runs.ts)
 *   out     the lines, newest first
 *   not     how a line looks (row-model.ts), or how a run is undone (write-plan.ts)
 */
import type { CompT } from "../clock-types.js";
import { getOrMake } from "../maps.js";
import type { HistoryRow, RevertOffer } from "./routes.js";

/** A run in the list, its rows newest first. */
export interface RunLine {
  kind: "run";
  batch: NonNullable<HistoryRow["batch"]>;
  rows: HistoryRow[];
  /** when its first and last rows were written */
  at: [first: string, last: string];
  /** from its earliest place in the composition to its latest; null when none of it plays */
  plays: [CompT, CompT] | null;
  /** how many of its rows are undone */
  undone: number;
  revert: RevertOffer;
}

const isUndone = (e: HistoryRow): boolean => e.revert?.undone === true;

export function historyLines(rows: readonly HistoryRow[]): (HistoryRow | RunLine)[] {
  const runs = new Map<string, HistoryRow[]>(), lines: (HistoryRow | HistoryRow[])[] = [];
  for (const e of rows) {
    if (!e.batch || e.batch.of < 2) { lines.push(e); continue; }
    getOrMake(runs, e.batch.id, () => { const run: HistoryRow[] = []; lines.push(run); return run; }).push(e);
  }
  return lines.map((l) => (Array.isArray(l) ? runLine(l) : l));
}

function runLine(rows: HistoryRow[]): RunLine {
  const at = rows.flatMap((e) => (e.compTime === null ? [] : [e.compTime])).sort((a, b) => a - b);
  const undone = rows.filter(isUndone).length;
  // each row is asked about by itself, and in the run's undo comes after those on top of it: one that can go is enough to ask
  const offers = rows.flatMap((e) => (e.revert && !isUndone(e) ? [e.revert] : [])), revert = offers.find((o) => o.ok) ?? offers[0] ?? rows[0].revert ?? { ok: false };
  const batch = rows[0].batch;
  if (!batch) throw new Error("a line of a run has the run's rows");
  return { kind: "run", batch, rows, at: [rows[rows.length - 1].at, rows[0].at], plays: at.length ? [at[0], at[at.length - 1]] : null, undone, revert };
}
