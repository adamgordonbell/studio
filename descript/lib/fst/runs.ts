/**
 * lib/fst/runs.ts — the action log as runs (what one command did for one fix type), which of them an
 * undo is asked for, and the lines that list them. `descript revert` is the command.
 */
import { advice, PROJECT } from "../command-line.js";
import { compsOf, reversalOf, type ActionEntry } from "./resolved.js";
import { selfCheckRun, type SelfCheck } from "./run-check.js";
import type { ResolvedProject } from "../types.js";

// rows of one command are written together, after its save; two commands are a save apart
const RUN_GAP_MS = 20 * 1000;

export interface Run {
  op: string;
  rows: ActionEntry[];
  from: string;
  to: string;
  /** the rows' run id, when they carry one */
  id?: string;
}

/** Group the log into runs: rows sharing a run id, whatever each did (`edit-comp` trims and removes in
 *  one save); for rows without one, neighbouring rows of
 *  one operation, each within RUN_GAP of the last. */
export function runsOf(entries: ActionEntry[]): Run[] {
  const runs: Run[] = [];
  for (const e of entries) {
    const last = runs[runs.length - 1];
    const id = e.runStamp?.id;
    // two writers' rows can lie between each other in the log: a run is all the rows with its id
    const run = id ? runs.find((r) => r.id === id) : last && !last.id && last.op === e.op && Date.parse(e.at) - Date.parse(last.to) <= RUN_GAP_MS ? last : undefined;
    if (run) {
      run.rows.push(e);
      run.to = e.at;
    } else runs.push({ op: e.op, rows: [e], from: e.at, to: e.at, ...(id ? { id } : {}) });
  }
  return runs;
}

/** The runs of fix type `op` that still have rows in effect, newest first: what `--op` undoes. */
export function runsToUndo(forward: ActionEntry[], live: Set<string | undefined>, op: string): Run[] {
  return runsOf(forward)
    .map((r) => ({ ...r, rows: r.rows.filter((e) => e.op === op) }))
    .filter((r) => r.rows.some((e) => e.id && live.has(e.id)))
    .reverse();
}

/** What a run is called: its run id, or its first row's where the rows have none. */
export const runId = (r: Run): string => r.id ?? r.rows[0].id ?? "";
/** A run's id as it is printed: the start of it, enough to type back. */
export const runName = (id: string): string => id.slice(0, 8);

/** Rows without those that say only which finding a write cleared, somewhere else, when another row of the same
 *  write says what it did: there is nothing of theirs to undo, and a run undone whole is not "partly refused". */
export function holding(rows: ActionEntry[]): ActionEntry[] {
  const holds = new Set(rows.flatMap((e) => (reversalOf(e).by === "none" ? [] : [`${e.at} ${e.op}`])));
  return rows.filter((e) => reversalOf(e).by !== "none" || !holds.has(`${e.at} ${e.op}`));
}

/** The one run an id, or the start of one, names. */
function runNamed(runs: Run[], typed: string): Run | { error: string } {
  const hits = typed ? runs.filter((r) => runId(r).startsWith(typed)) : [];
  return hits.length === 1 ? hits[0] : { error: hits.length ? `"${typed}" is the start of ${hits.length} runs' ids: give more of it` : `No run ${typed}: ${advice("revert", PROJECT, { preview: true })} lists them` };
}

/** The self-check of every run an undo touched (`done`, against `log` with the undo's rows in
 *  it). A run left partly undone, some of its rows refused, is not passed over: it is compared
 *  on the layers the undo gave back wholly, and says so (`selfCheckRun`'s `partial`). A
 *  mismatch is a mismatch either way: `revert` does not save it without --force-inexact. */
export function selfChecks(project: ResolvedProject, log: ActionEntry[], done: { row: ActionEntry }[], label: string, barrier: string[] = []): { label: string; check: SelfCheck }[] {
  const runIds = new Set(done.flatMap((d) => (d.row.runStamp?.id ? [d.row.runStamp.id] : [])));
  return [...runIds].map((runId) => ({ label, check: selfCheckRun(project, log, runId, { partial: true, ...(barrier.length ? { barrier: barrier.join(", ") } : {}) }) }));
}

/** What to undo: a run, or the one row asked for; newest first. */
export interface Unit { label: string; run?: Run; rows: ActionEntry[] }

/** The units one of `--row`, `--op`, `--since` or `--run` chooses, out of `forward` (the log without its
 *  reverting rows, oldest first) and `live` (ids still in effect). `error`: the choice is no row
 *  or run. `nothing`: a type with nothing left to undo. Rows already undone are still chosen: the
 *  undo refuses them one by one. Knows nothing of the project, the commit log or the gate. */
export function unitsToUndo(
  forward: ActionEntry[],
  live: Set<string | undefined>,
  choice: { row?: string; op?: string; run?: string; since?: string },
): { units: Unit[] } | { error: string } | { nothing: string } {
  const runs = runsOf(forward).reverse();
  const runUnit = (r: Run): Unit => ({ label: `run ${runName(runId(r))} (${when(r.from)})`, run: r, rows: holding(r.rows) });
  const { row } = choice;
  if (row) {
    const chosen = forward.filter((e): e is ActionEntry & { id: string } => !!e.id?.startsWith(row));
    if (chosen.length !== 1) return { error: chosen.length ? `"${choice.row}" matches ${chosen.length} rows: give more of the id` : `No row with id ${choice.row}` };
    return { units: [{ label: `row ${chosen[0].id.slice(0, 10)}`, run: runs.find((r) => r.rows.includes(chosen[0])), rows: chosen }] };
  }
  if (choice.op) {
    const byType = runsToUndo(forward, live, choice.op);
    if (byType.length) return { units: byType.map(runUnit) };
    const ops = [...new Set(forward.map((e) => e.op))];
    return { nothing: `Nothing of type "${choice.op}" is still applied${ops.length ? ` (types in the log: ${ops.join(", ")})` : ""}.` };
  }
  const applied = (r: Run) => holding(r.rows).filter((e) => e.id && live.has(e.id));
  if (choice.since) {
    const from = runNamed(runs, choice.since);
    if ("error" in from) return from;
    // what was undone already is not asked for again
    const units = runs.slice(0, runs.indexOf(from) + 1).flatMap((r) => (applied(r).length ? [{ ...runUnit(r), rows: applied(r) }] : []));
    return units.length ? { units } : { nothing: `Nothing since run ${choice.since} is still applied.` };
  }
  const named: Run[] = [];
  for (const typed of (choice.run ?? "").split(",")) {
    // a run id is never this short
    if (/^\d{1,5}$/.test(typed)) {
      const r = runs[Number(typed) - 1];
      if (!r) return { error: `No run ${typed}: the log has ${runs.length}` };
      named.push(r);
      continue;
    }
    const r = runNamed(runs, typed);
    if ("error" in r) return r;
    named.push(r);
  }
  return { units: runs.filter((r) => named.includes(r)).map(runUnit) };
}

/** The recorded runs, newest first and numbered as `--run` takes them, one line each. */
export const runLines = (runs: Run[], live: Set<string | undefined>): string[] =>
  runs.map((r, i) => {
    const undone = r.rows.filter((e) => e.id && !live.has(e.id)).length;
    const comps = [...new Set(r.rows.flatMap(compsOf))];
    return `run ${String(i + 1).padStart(3)}  ${runName(runId(r)).padEnd(8)}  ${when(r.from)}  ${r.op.padEnd(22)} ${String(r.rows.length).padStart(4)} row(s)  ${comps.join(",") || "sequence"}${undone ? `  (${undone === r.rows.length ? "undone" : `${undone} undone`})` : ""}`;
  });

/** Single rows, one line each. */
export const rowLines = (rows: ActionEntry[], live: Set<string | undefined>): string[] =>
  rows.map((e) => `${(e.id ?? "(no id)").slice(0, 10).padEnd(11)} ${when(e.at)}  ${e.op.padEnd(22)} ${compsOf(e).join(",") || "sequence"}${e.id && !live.has(e.id) ? "  (undone)" : ""}`);

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");
