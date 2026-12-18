#!/usr/bin/env tsx
/**
 * revert.ts — undo edits recorded in a project's action log, from the command line.
 *
 *   descript revert <project | episode>                    # list the recorded runs, newest first (read-only)
 *   descript revert <project | episode> --rows [--run N]   # list single rows (of run N)
 *   descript revert <project | episode> --run N [--apply]  # undo everything run N did
 *   descript revert <project | episode> --row <id> [--apply]   # undo one row (id prefix is enough)
 *     [--built-on-ok]   undo a sequence-level fix even though a composition was built after it
 *
 * Every edit these tools and FST make is appended to the project's action log with what it
 * changed, anchored to recording time (lib/fst/resolved.ts). FST's History tab undoes a row
 * from that record; this is the same engine (`computeRevert`, lib/fst/revert.ts) without the
 * browser. The undo is computed against the project as it is NOW, never replayed from a stored
 * inverse, and it is applied as a new edit: later work stays.
 *
 * A RUN is what one command did: neighbouring rows of the same operation, recorded within a
 * few seconds of each other (a silence pass is several hundred rows). The list numbers runs
 * from 1, newest first.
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
 *   - whatever `computeRevert` refuses (the span is audible again, the clip moved, …).
 *
 * Exit 0 when every chosen row was (or would be) undone, 1 when some were refused, 2 on usage.
 */

import fs from "node:fs";
import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { partialRebuildBase } from "../lib/store/sequence-alignment.js";
import { addResolved, buildActionRow, liveActions, readResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { computeRevert, rejoinRestoredEdits } from "../lib/fst/revert.js";
import { attachSourceAnchors, computeAppliedLanes, computeInverseEdits } from "../lib/fst/action-log.js";
import { parseCommitNote } from "../lib/commit-note.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { dataTomlForProject, findDataToml, loadEpisodePointers } from "../lib/episode/pointers.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";

// rows of one command are written together, after its save; two commands are a save apart
const RUN_GAP_MS = 20 * 1000;

interface Run {
  op: string;
  rows: ActionEntry[];
  from: string;
  to: string;
}

/** Group the log into runs: neighbouring rows of one operation, each within RUN_GAP of the last. */
export function runsOf(entries: ActionEntry[]): Run[] {
  const runs: Run[] = [];
  for (const e of entries) {
    const last = runs[runs.length - 1];
    if (last && last.op === e.op && Date.parse(e.at) - Date.parse(last.to) <= RUN_GAP_MS) {
      last.rows.push(e);
      last.to = e.at;
    } else runs.push({ op: e.op, rows: [e], from: e.at, to: e.at });
  }
  return runs;
}

/** The compositions a row was aimed at: its lanes say (a lane on a composition clip names it).
 *  A row with none edited the sequence or a track, which no rebuild replaces. */
const compsOf = (e: ActionEntry): string[] => [...new Set((e.applied ?? []).flatMap((l) => (l.comp ? [l.comp] : [])))];

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), ["run", "row"]);
  const apply = "apply" in options;
  const [input] = positional;
  if (!input) {
    console.error("Usage: descript revert <project | episode> [--rows] [--run N | --row <id>] [--apply]");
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

  if (!options.row && (runNo === undefined || "rows" in options)) {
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

  let chosen: ActionEntry[];
  if (options.row) {
    chosen = forward.filter((e) => e.id?.startsWith(options.row));
    if (chosen.length !== 1) {
      console.error(chosen.length ? `"${options.row}" matches ${chosen.length} rows: give more of the id` : `No row with id ${options.row}`);
      process.exit(2);
    }
  } else chosen = runs[runNo! - 1].rows;

  const store = new ProjectStore(jwt);
  const { project: loaded, projectInfo } = await store.load(projectId);
  console.log(`Project: "${projectInfo.name}"`);

  // when each composition was last built, from the project's own log (lib/commit-note.ts)
  const builtAt = new Map<string, string>();
  for (const c of (await store.commitLog(projectId)).commits) {
    if (c.server?.main === false) continue;
    const n = parseCommitNote(c.edit?.message);
    if (n?.ops.includes("build") && c.server?.timestamp) for (const name of c.touched?.whole ?? []) builtAt.set(name, c.server.timestamp);
  }

  // asked now, of the document as loaded: which drafts say what their compositions play
  const dataToml = dataTomlForProject(projectId);
  const inStep = dataToml ? compositionsInStep(dataToml, loaded.doc) : [];

  let project = loaded;
  const done: { row: ActionEntry; entry: ActionEntry }[] = [];
  const refused: { row: ActionEntry; why: string }[] = [];
  const at = new Date().toISOString();
  const owed = new Map<string, Edit>();
  // What the owed rebuild compares against: each sequence's words as they stood BEFORE the
  // first deferred clip edit. The rebuild re-merges only where the tracks changed since its
  // base; taken after the edits it would see no change and write the stale combined text
  // straight back (the words a silencing pass removed stayed out of the transcript after it
  // was undone). The spread pass batches the same way (lib/spread-crosstalk-edits.ts).
  let bases: Map<string, ReturnType<typeof partialRebuildBase>> | null = null;
  let restoredBands: Parameters<typeof rejoinRestoredEdits>[1] = [];
  const settle = (p: ResolvedProject): ResolvedProject => {
    if (owed.size === 0) return p;
    // join the clips the silences had split, so the rebuild sees the track as it was laid out
    const rejoin = rejoinRestoredEdits(p, restoredBands);
    const joined = rejoin.length ? applyEdits(p, rejoin, { rebuildLater: true }) : p;
    const out = applyEdits(joined, [...owed.values()], { rebuildBases: bases ?? undefined });
    owed.clear();
    bases = null;
    restoredBands = [];
    return out;
  };
  for (const row of [...chosen].reverse()) {
    // newest first: a later edit of the run may sit on top of an earlier one
    if (!row.id || !live.has(row.id)) {
      refused.push({ row, why: row.id ? "already undone" : "recorded before rows had ids" });
      continue;
    }
    const rebuilt = compsOf(row).find((c) => (builtAt.get(c) ?? "") > row.at);
    if (rebuilt) {
      refused.push({ row, why: `"${rebuilt}" was rebuilt since (${when(builtAt.get(rebuilt)!)}): the clips this row changed are gone` });
      continue;
    }
    // A fix made under the compositions (a redacted bleed, a silenced backchannel) that a
    // composition was BUILT on afterwards: the build placed its cuts around the silence, and
    // undoing the fix brings the words back under those cuts, where they now play in full or
    // in part. That is a change to how the composition sounds, so it is asked for by name.
    if (compsOf(row).length === 0 && !("built-on-ok" in options)) {
      const since = [...builtAt].filter(([, t]) => t > row.at).map(([name, t]) => `"${name}" (${when(t)})`);
      if (since.length) {
        refused.push({ row, why: `built on since: ${since.join(", ")} was built after this fix, with its cuts placed around the silence. Undoing brings the words back under those cuts. Pass --built-on-ok to undo anyway, then rebuild (or listen to) that composition` });
        continue;
      }
    }
    const plan = computeRevert(project, row);
    if (!plan.ok) {
      refused.push({ row, why: plan.reason });
      continue;
    }
    if (plan.edits.length === 0) {
      refused.push({ row, why: "nothing left to undo" });
      continue;
    }
    const pre = project;
    try {
      // A track-level undo is clip edits on the track plus "rebuild the sequence's transcript".
      // That rebuild is a whole-sequence pass, and a run is hundreds of rows: do the clip edits
      // now and the rebuild once, after the last row (the spread pass's way of batching,
      // lib/spread-crosstalk-edits.ts). Any other shape of undo is applied whole, after the
      // rebuilds owed so far.
      const rebuilds = plan.edits.filter((e) => e.type === "rebuildSequenceAlignment");
      const rest = plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment");
      if (!("no-batch" in options) && rebuilds.length > 0 && rest.every((e) => e.type === "replaceTau")) {
        bases ??= new Map(pre.sequences.map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)] as const));
        for (const e of rebuilds) owed.set(e.sequenceMediaRefId, e);
        project = applyEdits(pre, rest, { rebuildLater: true });
        for (const lane of row.applied ?? []) if (lane.kind === "silence" && lane.track) restoredBands.push({ refId: lane.refId, bands: lane.bands, host: lane.host });
      } else {
        project = applyEdits(settle(pre), plan.edits, { share: true });
      }
    } catch (e) {
      refused.push({ row, why: `could not be applied: ${(e as Error).message}` });
      continue;
    }
    // the reverting row, shaped as FST writes it, so History shows the pair and can redo it
    const lanes = computeAppliedLanes(pre, plan.edits);
    attachSourceAnchors(pre, lanes);
    const inverse = lanes.length === 0 ? computeInverseEdits(pre, plan.edits) : [];
    const entry = buildActionRow({ op: `revert:${row.op}`, at, lanes, comp: row.comp, spread: row.spreadRedo }, null, {
      ...(inverse.length ? { inverse } : {}),
      ...(row.spread ? { spreadRedo: row.spread } : {}),
      reverts: row.id,
    });
    done.push({ row, entry });
  }

  project = settle(project);

  console.log(`\n${done.length} of ${chosen.length} row(s) ${apply ? "undone" : "can be undone"}${refused.length ? `; ${refused.length} refused` : ""}`);
  const why = new Map<string, number>();
  for (const r of refused) why.set(r.why, (why.get(r.why) ?? 0) + 1);
  for (const [w, n] of why) console.log(`  refused ×${n}: ${w}`);

  if (done.length === 0) {
    store.discard(projectId);
    process.exit(refused.length ? 1 : 0);
  }
  const gate = store.gate(projectId, project);
  console.log(gate.length ? `Save gate: ${gate.length} error(s)\n${gate.slice(0, 8).map((g) => `  ${g}`).join("\n")}` : `Save gate: clear`);
  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run: pass --apply to save)`);
    process.exit(gate.length || refused.length ? 1 : 0);
  }
  if (gate.length) {
    store.discard(projectId);
    console.error(`\nNot saved: the save gate failed.`);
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
  process.exit(refused.length ? 1 : 0);
}

if (process.argv[1]?.endsWith("revert.ts")) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(2);
  });
}
