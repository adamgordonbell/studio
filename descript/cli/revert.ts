#!/usr/bin/env tsx
/**
 * revert.ts — undo edits recorded in a project's action log, from the command line.
 *
 *   descript revert <project | episode>                    # list the recorded runs, newest first (read-only)
 *   descript revert <project | episode> --rows [--run N]   # list single rows (of run N)
 *   descript revert <project | episode> --run <id>[,<id>] [--apply]  # undo everything a run did (every write prints its id)
 *   descript revert <project | episode> --since <id> [--apply]  # undo that run and every run after it still applied
 *   descript revert <project | episode> --row <id> [--apply]   # undo one row (id prefix is enough)
 *   descript revert <project | episode> --op <type> [--apply]  # undo every run of one fix type still applied, newest first
 *     [--open]          (the list too) through the running editor server, on the project it has open: an undo saved
 *                       past it leaves its page on a document that is no longer Descript's
 *     [--built-on-ok]   undo a sequence-level fix even though a composition was built after it
 *     [--past-rebuild]  undo a run although the sequence text was rewritten since (not exact)
 *                       (both: although the commit log cannot say)
 *     [--force-inexact] save although the self-check found the text not back as it was
 *     [--sequence <name>] where two sequences play the same recordings: the one the rows were made on
 *                       (else the one their composition plays; neither refuses — lib/sequence-scope.ts)
 *
 * Every edit these tools and FST make is appended to the project's action log with what it
 * changed, anchored to recording time (lib/fst/resolved.ts). FST's History tab undoes a row
 * from that record; this is the same engine (`computeRevert`, lib/fst/revert.ts) without the
 * browser. The undo is computed against the project as it is NOW, never replayed from a stored
 * inverse, and it is applied as a new edit: later work stays.
 *
 * A RUN is what one command did for one fix type: the rows that share a run id (`run` on the
 * row, lib/fst/run-check.ts); for rows recorded before runs had ids, neighbouring rows of the
 * same operation within a few seconds of each other (a silence pass is several hundred rows).
 * The list prints each run's id, which stays; and numbers them from 1, newest first, so any later edit
 * moves the number (`--run N` still takes it). `--op <type>` takes every run of that type that
 * still has rows in effect, newest first: undo by type.
 *
 * DRY RUN unless --apply. The dry run computes every row's undo, applies them in memory, and
 * prints what could not be undone and why, then the save gate's verdict. --apply saves one
 * commit, writes the reverting rows (so FST shows them undone and can redo them), and, when an
 * episode's data.toml names the project, runs `descript sync` so the transcript and drafts
 * follow the sequence again, and `descript pull` for a composition the undo changed, so its
 * draft still says what it plays.
 *
 * Refused, never guessed:
 *   - a row already undone;
 *   - a row aimed at a composition that has been REBUILT since: the clips it describes are gone,
 *     and undoing it against the new ones could bring back words the new draft dropped on
 *     purpose. (A row on the sequence or a track survives any rebuild and stays undoable.)
 *   - a row on the sequence or a track that a composition was BUILT on afterwards, unless
 *     --built-on-ok: the build placed its cuts around the silence, so undoing brings the words
 *     back under cuts that were not made for them. With the flag: undo, then rebuild that
 *     composition (or listen to it).
 *   - whatever `computeRevert` refuses (the span is audible again, the clip moved, …);
 *   - a run that the sequence text was REWRITTEN after (a full rebuild, a span repair, a
 *     transcript replace: the commit notes in lib/fst/fix-ops.ts SEQUENCE_REWRITE_NOTES),
 *     unless --past-rebuild. The undo re-merges only its own spans, so words the rewrite
 *     changed elsewhere stay changed and the stored text cannot come back as it was. The
 *     audio does come back: with the flag the run is undone and the self-check is skipped;
 *   - anything, when the project's commit log came back incomplete: it cannot say that none of
 *     this happened. --past-rebuild goes past it (a fix on the sequence or a track needs
 *     --built-on-ok as well); the self-check still runs. A log that is all there but could not
 *     be replayed still says what was built and rewritten, and when: then only a row older than
 *     a build is refused, since which composition the build made cannot be told.
 *
 * THE SELF-CHECK. A run's first row carries a fingerprint of the text as it stood before the
 * run (lib/fst/run-check.ts). When an undo leaves a whole run undone, the text is compared
 * with it: the track clips, each sequence's stored text, each composition's text. A difference
 * is printed and the undo is NOT saved (exit 1) unless --force-inexact. Later work still in
 * effect makes the comparison unfair; then the check says it was skipped and why. A run left
 * partly undone (some rows refused) is compared on the layers the undo gave back wholly (the
 * tracks, the sequence text, each composition no refused row is on), held to the same rule,
 * and its line says it was partial.
 *
 * Exit codes (cli/exit.ts): 0 every chosen row was undone, or a dry run that would undo some (it lists
 * those refused), or --force-inexact saved past a mismatch, which is printed; 3 some were undone and some
 * refused; 1 nothing was: all refused, the self-check failed (without --force-inexact) or the save gate
 * did; 2 on usage or a crash; 4 when the return gate stops it. docs/fix-runs.md has the table.
 *
 * It ends in a receipt, as every write does (lib/receipt.ts). `--if-head <revision>` (a receipt's `after`)
 * refuses when the project is at another. Listing needs no login where the project is named by its id.
 */

import fs from "node:fs";
import path from "node:path";
import { commandFlags, flagAs, GATE_FLAGS, orFlagExit } from "./flags.js";
import { acting, planned, RECEIPT_FLAGS, type ReceiptFlags } from "./acting.js";
import { EXIT, exitFor, runMain } from "./exit.js";
import { compToEdit, get, readingProject } from "./fst-client.js";
import { make } from "./fst-ops.js";
import { UNDONE } from "../lib/receipt.js";
import { Refused } from "../lib/refused.js";
import { MIN_SELECTOR_LEN, resolveProjectId } from "./shared.js";
import { parseProjectId } from "../lib/descript-api.js";
import { compsOf, liveActions, readResolved, resolvedDir, type ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { cname, selectComposition } from "../lib/pick-comp.js";
import { revertGuards } from "../lib/fst/revert-since.js";
import { describeSelfCheck, selfCheckRun, type SelfCheck } from "../lib/fst/run-check.js";
import { dataTomlOfProject, openEpisodeIfNamed } from "./open-episode.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import type { ResolvedProject } from "../lib/types.js";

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

/** `--run`, `--since`: ids, or places in the list, by commas. */
function runRef(typed: string): void {
  if (!/^[\w-]+(,[\w-]+)*$/.test(typed)) throw new Error("wants a run's id, as every write and the list print it");
}

/** The one run an id, or the start of one, names. */
function runNamed(runs: Run[], typed: string): Run | { error: string } {
  const hits = typed ? runs.filter((r) => runId(r).startsWith(typed)) : [];
  return hits.length === 1 ? hits[0] : { error: hits.length ? `"${typed}" is the start of ${hits.length} runs' ids: give more of it` : `No run ${typed}: \`descript revert <project>\` lists them` };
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
  const runUnit = (r: Run): Unit => ({ label: `run ${runName(runId(r))} (${when(r.from)})`, run: r, rows: r.rows });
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
  const applied = (r: Run) => r.rows.filter((e) => e.id && live.has(e.id));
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

type OpenFlags = { rows?: string; row?: string; op?: string; run?: string; since?: string; apply?: string } & ReceiptFlags;

/** `--open`: the undo the editor's History makes, row by row, newest first, each planned by the server
 *  on the document as the one before it left it. */
async function revertOpen(projectRef: string, options: OpenFlags): Promise<void> {
  const { projectId = "" } = await get<{ projectId?: string }>("/status");
  if (projectRef.length < 6 || !projectId.startsWith(projectRef)) throw new Refused(`the editor has project ${projectId} open, not ${projectRef}: open it there, or leave out --open`);
  readingProject(projectId);
  const log = readResolved(projectId);
  const live = new Set(liveActions(log).map((e) => e.id));
  const forward = log.filter((e) => !e.reverts);
  if (!options.row && !options.op && !options.since && (!options.run || "rows" in options)) return listRuns(projectId, options);
  const chosen = unitsToUndo(forward, live, options);
  if ("error" in chosen) throw new Refused(chosen.error);
  if ("nothing" in chosen) return void console.log(chosen.nothing);
  const rows = chosen.units.flatMap((u) => [...u.rows].reverse());
  if (!("apply" in options)) {
    for (const line of rowLines(rows, live)) console.log(line);
    console.log(`\n(nothing undone: pass --apply to undo ${rows.length === 1 ? "this row" : `these ${rows.length} rows`})`);
    const which = (["row", "op", "since", "run"] as const).flatMap((k) => (options[k] ? [`--${k} ${options[k]}`] : []))[0];
    return planned([{ run: `descript revert ${projectId} ${which} --open --apply`, why: `undoes ${rows.length} row(s)` }]);
  }
  await acting(await compToEdit(rows.find((e) => e.comp)?.comp), options, async () => {
    let done = 0;
    const notDone: string[] = [];
    const applied = (id: string | undefined) => liveActions(readResolved(projectId)).some((e) => e.id === id);
    for (const e of rows) {
      // the rows of one write go together: the undo of the first took this one with it
      if (live.has(e.id) && !applied(e.id)) {
        done++;
        continue;
      }
      try {
        await make("revert", { id: e.id ?? "" }, `the undo of ${e.op}`);
        console.log(`undone: ${rowLines([e], live)[0]}`);
        done++;
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        notDone.push(`row ${e.id?.slice(0, 10) ?? e.op}: ${err.message}`);
        console.log(`NOT undone: ${rowLines([e], live)[0]}: ${err.message}`);
      }
    }
    return { done, notDone };
  });
}

/** The project an id, or the start of one, names among those with a log on this machine: no login. */
function recordedProject(typed: string): string | undefined {
  const id = parseProjectId(typed);
  if (id) return id;
  const logs = typed.length >= MIN_SELECTOR_LEN && fs.existsSync(resolvedDir()) ? fs.readdirSync(resolvedDir()).filter((f) => f.endsWith(".json") && f.startsWith(typed)) : [];
  return logs.length === 1 ? path.basename(logs[0], ".json") : undefined;
}

/** The runs of a project, or the rows of one: reads the log on this machine and nothing else. */
function listRuns(projectId: string, options: { rows?: string; run?: string }): void {
  const log = readResolved(projectId);
  const live = new Set(liveActions(log).map((e) => e.id));
  const forward = log.filter((e) => !e.reverts);
  if (!("rows" in options)) {
    if (forward.length === 0) console.log(`No recorded edits for this project on this machine (${projectId}).`);
    for (const line of runLines(runsOf(forward).reverse(), live)) console.log(line);
    return;
  }
  const one = options.run === undefined ? undefined : unitsToUndo(forward, live, { run: options.run });
  if (one && !("units" in one)) return void refuseChoice("error" in one ? one.error : one.nothing);
  for (const line of rowLines(one ? one.units.flatMap((u) => u.rows) : forward.slice(-60), live)) console.log(line);
  if (!one && forward.length > 60) console.log(`… the newest 60 of ${forward.length}; --run <id> --rows lists one run`);
}

const refuseChoice = (why: string): never => {
  console.error(why);
  process.exit(EXIT.error);
};

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["run", "since", "row", "op", "sequence", ...RECEIPT_FLAGS.values], booleans: ["apply", "rows", "open", "built-on-ok", "past-rebuild", "force-inexact", "no-sync", "no-batch", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const [input] = positional;
  if (!input) {
    console.error("Usage: descript revert <project | episode> [--rows] [--run <id> | --since <id> | --row <id> | --op <type>] [--open] [--sequence <name>] [--apply]");
    process.exit(EXIT.error);
  }
  // an episode (number, folder, data.toml) or a project
  for (const f of ["run", "since"] as const) orFlagExit(() => flagAs(options, f, runRef));
  const projectRef = openEpisodeIfNamed(input)?.projectId ?? input;
  const listing = !options.row && !options.op && !options.since && (!options.run || "rows" in options);
  if (listing && options["if-head"]) throw new Error("--if-head goes with an undo: this only reads");
  if ("open" in options) return revertOpen(projectRef, options);
  const recorded = listing ? recordedProject(projectRef) : undefined;
  if (recorded) return listRuns(recorded, options);
  const { jwt, projectId } = await resolveProjectId(projectRef);
  if (listing) return listRuns(projectId, options);
  // the episode whose files follow the undo, asked before anything is written
  const dataToml = "no-sync" in options ? null : dataTomlOfProject(projectId);

  // What to undo is chosen from the log as it was listed, before the return gate: a reset the gate
  // saves records runs of its own, which would move every run's number.
  const listed = readResolved(projectId);
  const liveBefore = new Set(liveActions(listed).map((e) => e.id));
  // forward rows only: a reverting row is undone by redoing in FST, not from here
  const forward = listed.filter((e) => !e.reverts);
  const chosen = unitsToUndo(forward, liveBefore, { row: options.row, op: options.op, run: options.run, since: options.since });
  if ("error" in chosen) return refuseChoice(chosen.error);
  if ("nothing" in chosen) {
    console.log(chosen.nothing);
    return;
  }
  const { units } = chosen;

  // Sequence twins (lib/sequence-twins.ts): the undo is computed within the one sequence the rows
  // were made on — --sequence, else the composition every chosen row names; neither refuses.
  const rowComps = [...new Set(units.flatMap((u) => u.rows.flatMap(compsOf)))];
  const { store, project: loaded, projectInfo, target: scope } = await openLive(jwt, projectId, {
    apply,
    ifHead: options["if-head"],
    resolve: (p) => {
      // (a composition the rows name that is no longer there says nothing about the sequence)
      const rowComp = rowComps.length === 1 ? selectComposition(p.compositions, rowComps[0]) : undefined;
      return resolveSequenceScope(p, { sequence: options.sequence, composition: rowComp?.status === "found" ? cname(rowComp.comp) : undefined });
    },
  });
  const all = readResolved(projectId); // with the rows of a reset the gate has just saved
  const live = new Set(liveActions(all).map((e) => e.id));
  console.log(`Project: "${projectInfo.name}"`);

  // what the project's own log says happened since each row (lib/fst/revert-since.ts)
  const guards = revertGuards(await store.commitLog(projectId), { builtOnOk: "built-on-ok" in options, pastRebuild: "past-rebuild" in options });

  // asked now, of the document as loaded: which drafts say what their compositions play
  const inStep = dataToml ? await compositionsInStep(dataToml, loaded.doc) : [];

  if (scope) console.log(`Sequence: ${describeScope(loaded, scope)} (sequences over the same recordings left out)`);
  let project = scopedProject(loaded, scope);
  let log = all;
  const done: { row: ActionEntry; entry: ActionEntry }[] = [];
  const refused: { row: ActionEntry; why: string }[] = [];
  const checks: { label: string; check: SelfCheck }[] = [];
  const at = new Date().toISOString();
  for (const u of units) {
    // The sequence text rewritten since this run: its undo cannot give the text back.
    const { rewrites: barrier, refused: runRefused } = guards.run(u.run?.from ?? u.rows[0].at);
    if (runRefused) {
      for (const row of u.rows) if (row.id && live.has(row.id)) refused.push({ row, why: runRefused.why });
      console.log(`${u.label}  ${u.rows[0].op}: refused, ${runRefused.short}`);
      continue;
    }
    const r = undoRows(project, u.rows, { live, refuse: guards.row, noBatch: "no-batch" in options, at, log });
    project = r.project;
    done.push(...r.done);
    refused.push(...r.refused);
    log = [...log, ...r.done.map((d) => d.entry)];
    console.log(`${u.label}  ${u.rows[0].op}: ${r.done.length} of ${u.rows.length} row(s) ${apply ? "undone" : "can be undone"}${r.refused.length ? `, ${r.refused.length} refused` : ""}${barrier.length ? `  (past ${barrier.join(", ")}: not exact)` : ""}`);
    for (const c of selfChecks(project, log, r.done, u.label, barrier)) {
      checks.push(c);
      console.log(`  ${describeSelfCheck(c.check).split("\n").join("\n  ")}`);
    }
  }

  const chosenCount = units.reduce((n, u) => n + u.rows.length, 0);
  console.log(`\n${done.length} of ${chosenCount} row(s) ${apply ? "undone" : "can be undone"}${refused.length ? `; ${refused.length} refused` : ""}`);
  const why = new Map<string, number>();
  for (const r of refused) why.set(r.why, (why.get(r.why) ?? 0) + 1);
  for (const [w, n] of why) console.log(`  refused ×${n}: ${w}`);

  if (done.length === 0) {
    store.discard(projectId);
    process.exit(exitFor({ done: 0, not: refused.length }));
  }
  const inexact = checks.filter((c) => c.check.status === "mismatch");
  // What the commit says of itself decides whether a later rebuild is still safe
  // (lib/episode/stage.ts): undoing a sequence edit leaves every composition rebuildable;
  // undoing part of what was done to a composition is a hand edit to it.
  const comps = [...new Set(done.flatMap((d) => compsOf(d.row)))];
  const ops = [...new Set(done.map((d) => d.row.op.replace(/[\s,]+/g, "_")))];
  const saved = await finishLiveEdit({
    store, projectId, project, apply,
    note: { ops: comps.length ? ops.map((o) => `revert:${o}`) : ["revert:sequence"] },
    refusals: inexact.length && !("force-inexact" in options) ? [`the self-check found the text not back as it was before ${inexact.map((c) => c.label).join(", ")} (--force-inexact saves anyway)`] : [],
    history: [{ op: "revert", pre: loaded, rows: () => done.map((d) => d.entry) }],
    notDone: refused.map((r) => `row ${r.row.id?.slice(0, 10) ?? r.row.op}: ${r.why}`),
    noUndo: UNDONE,
    ...(dataToml ? { follow: { dataToml, inStep } } : {}),
  });
  // a dry run did what it was asked, and lists what would stay
  if (saved) process.exitCode = exitFor({ done: done.length, not: refused.length });
}

if (process.argv[1]?.endsWith("revert.ts")) {
  runMain(main);
}
