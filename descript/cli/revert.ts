#!/usr/bin/env tsx
/**
 * revert.ts — undo edits recorded in a project's action log, from the command line.
 *
 *   descript revert <project | episode>                    # list the recorded runs, newest first (read-only)
 *   descript revert <project | episode> --rows [--run N]   # list single rows (of run N)
 *   descript revert <project | episode> --run N [--apply]  # undo everything run N did
 *   descript revert <project | episode> --row <id> [--apply]   # undo one row (id prefix is enough)
 *   descript revert <project | episode> --op <type> [--apply]  # undo every run of one fix type still applied, newest first
 *     [--built-on-ok]   undo a sequence-level fix even though a composition was built after it
 *     [--past-rebuild]  undo a run although the sequence text was rewritten since (not exact)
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
 * The list numbers runs from 1, newest first. `--op <type>` takes every run of that type that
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
 *     audio does come back: with the flag the run is undone and the self-check is skipped.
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
 * Exit 0 when every chosen row was (or would be) undone; 1 when some were refused (with
 * --apply the rows that could be undone are still saved), the self-check failed (not saved
 * without --force-inexact) or the save gate failed (not saved); 2 on usage or a crash; 4 when
 * the return gate stops it (nothing written). docs/fix-runs.md has the table.
 */

import fs from "node:fs";
import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { addResolved, liveActions, readResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { describeSelfCheck, rewritesSince, selfCheckRun, type SelfCheck } from "../lib/fst/run-check.js";
import { parseCommitNote } from "../lib/commit-note.js";
import { dataTomlForProject, findDataToml, loadEpisodePointers } from "../lib/episode/pointers.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";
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

/** Group the log into runs: rows sharing a run id; for rows without one, neighbouring rows of
 *  one operation, each within RUN_GAP of the last. */
export function runsOf(entries: ActionEntry[]): Run[] {
  const runs: Run[] = [];
  for (const e of entries) {
    const last = runs[runs.length - 1];
    const same = last && last.op === e.op && (e.runStamp?.id || last.id ? e.runStamp?.id === last.id : Date.parse(e.at) - Date.parse(last.to) <= RUN_GAP_MS);
    if (last && same) {
      last.rows.push(e);
      last.to = e.at;
    } else runs.push({ op: e.op, rows: [e], from: e.at, to: e.at, ...(e.runStamp?.id ? { id: e.runStamp.id } : {}) });
  }
  return runs;
}

/** The runs of fix type `op` that still have rows in effect, newest first: what `--op` undoes. */
export function runsToUndo(forward: ActionEntry[], live: Set<string | undefined>, op: string): Run[] {
  return runsOf(forward)
    .filter((r) => r.op === op && r.rows.some((e) => e.id && live.has(e.id)))
    .reverse();
}

/** A run's number in the list (`runsOf(forward).reverse()`, newest first, from 1): the one
 *  `--run N` takes and every message uses. Found by the run's first row, so a run built by
 *  another `runsOf` call (runsToUndo) gets the same number. */
export function runNumber(listed: Run[], r: Run): number {
  return listed.findIndex((x) => x.rows[0] === r.rows[0]) + 1;
}

/** The self-check of every run an undo touched (`done`, against `log` with the undo's rows in
 *  it). A run left partly undone, some of its rows refused, is not passed over: it is compared
 *  on the layers the undo gave back wholly, and says so (`selfCheckRun`'s `partial`). A
 *  mismatch is a mismatch either way: `revert` does not save it without --force-inexact. */
export function selfChecks(project: ResolvedProject, log: ActionEntry[], done: { row: ActionEntry }[], label: string, barrier: string[] = []): { label: string; check: SelfCheck }[] {
  const runIds = new Set(done.flatMap((d) => (d.row.runStamp?.id ? [d.row.runStamp.id] : [])));
  return [...runIds].map((runId) => ({ label, check: selfCheckRun(project, log, runId, { partial: true, ...(barrier.length ? { barrier: barrier.join(", ") } : {}) }) }));
}

/** The compositions a row was aimed at: its lanes say (a lane on a composition clip names it).
 *  A row with none edited the sequence or a track, which no rebuild replaces. */
const compsOf = (e: ActionEntry): string[] => [...new Set((e.applied ?? []).flatMap((l) => (l.comp ? [l.comp] : [])))];

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), ["run", "row", "op", "sequence"]);
  const apply = "apply" in options;
  const [input] = positional;
  if (!input) {
    console.error("Usage: descript revert <project | episode> [--rows] [--run N | --row <id> | --op <type>] [--sequence <name>] [--apply]");
    process.exit(2);
  }
  // an episode (number, folder, data.toml) or a project
  let projectRef = input;
  try {
    if (/^\d+$/.test(input) || fs.existsSync(input)) projectRef = loadEpisodePointers(findDataToml(input, process.env.STUDIO_CWD ?? process.cwd())).projectId;
  } catch {
    /* not an episode: take it as a project */
  }
  const { jwt, projectId } = await resolveProjectId(projectRef);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: false });

  const all = readResolved(projectId);
  const live = new Set(liveActions(all).map((e) => e.id));
  // forward rows only: a reverting row is undone by redoing in FST, not from here
  const forward = all.filter((e) => !e.reverts);
  const runs = runsOf(forward).reverse();

  const runNo = options.run ? Number(options.run) : undefined;
  if (runNo !== undefined && !(runNo >= 1 && runNo <= runs.length)) {
    console.error(`No run ${options.run}: the log has ${runs.length} (descript revert ${input} lists them)`);
    process.exit(2);
  }

  if (!options.row && !options.op && (runNo === undefined || "rows" in options)) {
    if ("rows" in options) {
      const rows = runNo ? runs[runNo - 1].rows : forward.slice(-60);
      for (const e of rows) console.log(`${(e.id ?? "(no id)").slice(0, 10).padEnd(11)} ${when(e.at)}  ${e.op.padEnd(22)} ${compsOf(e).join(",") || "sequence"}${e.id && !live.has(e.id) ? "  (undone)" : ""}`);
      if (!runNo && forward.length > 60) console.log(`… the newest 60 of ${forward.length}; --run N --rows lists one run`);
    } else {
      if (runs.length === 0) console.log(`No recorded edits for this project on this machine (${projectId}).`);
      runs.forEach((r, i) => {
        const undone = r.rows.filter((e) => e.id && !live.has(e.id)).length;
        const comps = [...new Set(r.rows.flatMap(compsOf))];
        console.log(`run ${String(i + 1).padStart(3)}  ${when(r.from)}  ${r.op.padEnd(22)} ${String(r.rows.length).padStart(4)} row(s)  ${comps.join(",") || "sequence"}${undone ? `  (${undone === r.rows.length ? "undone" : `${undone} undone`})` : ""}`);
      });
    }
    return;
  }

  // What to undo, as units: each a run (or the one row asked for), newest first.
  let units: { label: string; run?: Run; rows: ActionEntry[] }[];
  if (options.row) {
    const chosen = forward.filter((e) => e.id?.startsWith(options.row));
    if (chosen.length !== 1) {
      console.error(chosen.length ? `"${options.row}" matches ${chosen.length} rows: give more of the id` : `No row with id ${options.row}`);
      process.exit(2);
    }
    const run = runs.find((r) => r.rows.includes(chosen[0]));
    units = [{ label: `row ${chosen[0].id!.slice(0, 10)}`, run, rows: chosen }];
  } else if (options.op) {
    const byType = runsToUndo(forward, live, options.op);
    if (byType.length === 0) {
      const ops = [...new Set(forward.map((e) => e.op))];
      console.log(`Nothing of type "${options.op}" is still applied${ops.length ? ` (types in the log: ${ops.join(", ")})` : ""}.`);
      return;
    }
    units = byType.map((r) => ({ label: `run ${runNumber(runs, r)} (${when(r.from)})`, run: r, rows: r.rows }));
  } else {
    const r = runs[runNo! - 1];
    units = [{ label: `run ${runNo} (${when(r.from)})`, run: r, rows: r.rows }];
  }

  const store = new ProjectStore(jwt);
  const { project: loaded, projectInfo } = await store.load(projectId);
  console.log(`Project: "${projectInfo.name}"`);

  // when each composition was last built, and what rewrote the sequence text, from the
  // project's own log (lib/commit-note.ts)
  const commits = (await store.commitLog(projectId)).commits;
  const builtAt = new Map<string, string>();
  for (const c of commits) {
    if (c.server?.main === false) continue;
    const n = parseCommitNote(c.edit?.message);
    if (n?.ops.includes("build") && c.server?.timestamp) for (const name of c.touched?.whole ?? []) builtAt.set(name, c.server.timestamp);
  }

  // asked now, of the document as loaded: which drafts say what their compositions play
  const dataToml = dataTomlForProject(projectId);
  const inStep = dataToml ? compositionsInStep(dataToml, loaded.doc) : [];

  const refuse = (row: ActionEntry): string | null => {
    const rebuilt = compsOf(row).find((c) => (builtAt.get(c) ?? "") > row.at);
    if (rebuilt) return `"${rebuilt}" was rebuilt since (${when(builtAt.get(rebuilt)!)}): the clips this row changed are gone`;
    // A fix made under the compositions (a redacted bleed, a silenced backchannel) that a
    // composition was BUILT on afterwards: the build placed its cuts around the silence, and
    // undoing the fix brings the words back under those cuts, where they now play in full or
    // in part. That is a change to how the composition sounds, so it is asked for by name.
    if (compsOf(row).length === 0 && !("built-on-ok" in options)) {
      const since = [...builtAt].filter(([, t]) => t > row.at).map(([name, t]) => `"${name}" (${when(t)})`);
      if (since.length) return `built on since: ${since.join(", ")} was built after this fix, with its cuts placed around the silence. Undoing brings the words back under those cuts. Pass --built-on-ok to undo anyway, then rebuild (or listen to) that composition`;
    }
    return null;
  };

  // Sequence twins (lib/sequence-twins.ts): the undo is computed within the one sequence the rows
  // were made on — --sequence, else the composition every chosen row names; neither refuses.
  const rowComps = [...new Set(units.flatMap((u) => u.rows.flatMap(compsOf)))];
  let scope;
  try {
    scope = resolveSequenceScope(loaded, { sequence: options.sequence, composition: rowComps.length === 1 ? rowComps[0] : undefined });
  } catch (e) {
    store.discard(projectId);
    throw e;
  }
  if (scope) console.log(`Sequence: ${describeScope(loaded, scope)} (sequences over the same recordings left out)`);
  let project = scopedProject(loaded, scope);
  let log = all;
  const done: { row: ActionEntry; entry: ActionEntry }[] = [];
  const refused: { row: ActionEntry; why: string }[] = [];
  const checks: { label: string; check: SelfCheck }[] = [];
  const at = new Date().toISOString();
  for (const u of units) {
    // The sequence text rewritten since this run: its undo cannot give the text back.
    const barrier = rewritesSince(commits, u.run?.from ?? u.rows[0].at);
    if (barrier.length && !("past-rebuild" in options)) {
      const why = `the sequence text was rewritten since (${barrier.join(", ")}): the undo would not give the stored text back as it was. Pass --past-rebuild to undo anyway (the audio comes back; the text is merged as it is now)`;
      for (const row of u.rows) if (row.id && live.has(row.id)) refused.push({ row, why });
      console.log(`${u.label}  ${u.rows[0].op}: refused, sequence text rewritten since`);
      continue;
    }
    const r = undoRows(project, u.rows, { live, refuse, noBatch: "no-batch" in options, at, log });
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
    process.exit(refused.length ? 1 : 0);
  }
  const inexact = checks.filter((c) => c.check.status === "mismatch");
  const gate = store.gate(projectId, project);
  console.log(gate.length ? `Save gate: ${gate.length} error(s)\n${gate.slice(0, 8).map((g) => `  ${g}`).join("\n")}` : `Save gate: clear`);
  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run: pass --apply to save)`);
    process.exit(gate.length || refused.length || inexact.length ? 1 : 0);
  }
  if (gate.length) {
    store.discard(projectId);
    console.error(`\nNot saved: the save gate failed.`);
    process.exit(1);
  }
  if (inexact.length && !("force-inexact" in options)) {
    store.discard(projectId);
    console.error(`\nNot saved: the self-check found the text not back as it was before ${inexact.map((c) => c.label).join(", ")}. Pass --force-inexact to save anyway.`);
    process.exit(1);
  }

  // What the commit says of itself decides whether a later rebuild is still safe
  // (lib/episode/stage.ts): undoing a sequence edit leaves every composition rebuildable;
  // undoing part of what was done to a composition is a hand edit to it.
  const comps = [...new Set(done.flatMap((d) => compsOf(d.row)))];
  const ops = [...new Set(done.map((d) => d.row.op.replace(/[\s,]+/g, "_")))];
  await store.save(projectId, project, { note: comps.length ? { ops: ops.map((o) => `revert:${o}`) } : { ops: ["revert:sequence"] } });
  try {
    addResolved(projectId, done.map((d) => d.entry));
    console.log(`   Recorded ${done.length} reverting row(s).`);
  } catch (e) {
    console.warn(`   (the undo is saved, but its rows were not recorded: ${(e as Error).message})`);
  }

  if (dataToml && !("no-sync" in options)) followEpisode(dataToml, inStep);
  process.exit(refused.length || inexact.length ? 1 : 0);
}

if (process.argv[1]?.endsWith("revert.ts")) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(2);
  });
}
