#!/usr/bin/env tsx
/**
 * edit-comp.ts — apply a JSON list of composition clip edits, by clip index. DRY RUN unless --apply.
 *
 *   descript edit-comp <project> --comp <name> <edits.json>                 # plan + save-gate report, saves nothing
 *   descript edit-comp <project> --comp <name> <edits.json> --apply         # the same, then saves (live edit)
 *   descript edit-comp <project> --comp <name> <edits.json> --expect comp.json   # also diff the result against a tau list
 *   descript edit-comp <project> --comp <name> --list [--range 20-40]       # the clips with their indexes (read-only)
 *   descript edit comp …                                                    # same command, spelled as an edit op
 *
 * edits.json is one array, applied in order (full spec: lib/comp-edits.ts):
 *
 *   [{"op":"remove", "idx":[21,22,23]},
 *    {"op":"trim",   "idx":24, "edge":"start", "to":2009.2},
 *    {"op":"merge",  "idx":130},
 *    {"op":"cut",    "s0":1804.4, "s1":1804.9},
 *    {"op":"set",    "idx":7, "pieces":[[371.2, 374.9]]},
 *    {"op":"move",   "idx":[40,41], "before":36}]
 *
 * `idx` counts the composition's audio taus (spacers included) BEFORE any edit — every index is
 * resolved to a tau id up front, so a remove never shifts the indexes after it. `--list` prints
 * them (with `--range a-b` to narrow); a `--list` run with an edits file prints both. Times are
 * SOURCE seconds (audioSegment.offset space, the span column of `--list`). `cut` takes a source
 * span and lands on whichever clip holds it at apply time. A comp that plays from two sequences
 * has two clocks, so `--list` then tags each clip `[sequence]`, and a span held by clips of both
 * needs `"ref": "<sequence name or ref id>"` (refused without it); a span
 * within a frame of a clip edge becomes an edge trim (both edges: a remove), so no sliver is left.
 * `set` swaps a clip for other source spans — a take swap — with no bound against the neighbours.
 * `move` reorders: the listed clips (in that order) are lifted and reinserted before clip `before`
 * (or `"end"`); the clips are untouched — same ids, spans, text — so a split at the line boundary
 * (`cut`/`set`) comes first when a sentence shares a clip with its neighbour.
 *
 * What the dry run prints: each step with the source times it resolved to; taus and length before
 * → after; every touched tau (*) with its neighbours in the AFTER list (source span, source gap to
 * the previous tau, first words); then THE SAVE GATE — `validateDocumentDeep` plus `lintForSave`
 * against the loaded document (duplicate ids, unordered components, and no NEW tau-text-drift) —
 * exactly what `ProjectStore.save` will refuse on. Exit 1 when the gate fails, in either mode.
 *
 * `--expect <comp.json>` compares the after-state taus with `{taus:[{offset,duration}]}` positionally
 * (2 ms). `--comp` may be omitted when the project has one composition. `--force` loads a document
 * that fails structural validation (warnings instead of an abort) — it does NOT force the save.
 *
 * All edits are live once --apply is given. Work on `descript clone` first when unsure. On save, the
 * removals are recorded to FST History (revertible there) like every other CLI edit.
 */

import { readFileSync } from "node:fs";
import { compositionOrExit, parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { soleComposition } from "../lib/pick-comp.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import {
  parseCompEditSpecs,
  planCompEdits,
  applyCompEditPlan,
  describeCompEdits,
  compareCompTaus,
  listCompTaus,
  sequenceTagger,
  audioTaus,
  findComp,
} from "../lib/comp-edits.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

const USAGE =
  "Usage: descript edit-comp <project> --comp <name> <edits.json> [--expect <comp.json>] [--apply] [--force]\n" +
  "       descript edit-comp <project> --comp <name> --list [--range 20-40]     # the clips with their indexes (read-only)";

function parseRange(s: string | undefined): [number, number] | undefined {
  if (!s) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(s);
  if (!m) throw new Error(`--range wants a-b (clip indexes), got "${s}"`);
  return [Number(m[1]), Number(m[2])];
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "expect", "range"]);
  const apply = "apply" in options;
  const force = "force" in options;
  const list = "list" in options;
  const [input, editsPath] = positional;
  if (!input || (!editsPath && !list)) {
    console.error(USAGE);
    process.exit(1);
  }

  // Parse the file before touching the network — a typo in the spec should fail in a millisecond.
  const specs = editsPath ? parseCompEditSpecs(JSON.parse(readFileSync(editsPath, "utf8"))) : [];
  const range = parseRange(options.range);

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  // share: true — every step goes through applyEdits' immer path (replaceTau), so the diff on save
  // is the structural-sharing fast path (see ProjectStore.load).
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);

  const rc = options.comp ? compositionOrExit(loaded.compositions, options.comp) : soleComposition(loaded.compositions, projectInfo.name);
  const comp = rc.composition.name ?? options.comp;
  console.log(`   Composition: "${comp}" (${audioTaus(rc).length} audio taus)`);

  if (list) {
    console.log(`\n   #idx  comp time  source span        dur     words   (idx is what edits.json addresses)`);
    // [sequence] column only when the comp plays from more than one (a cut's "ref" names it)
    for (const line of listCompTaus(rc, range, sequenceTagger(loaded, rc))) console.log(`   ${line}`);
    if (!editsPath) {
      store.discard(projectId);
      return;
    }
  }

  console.log(`\n3. Planning ${specs.length} edit(s)...`);
  const plan = planCompEdits(loaded, comp, specs);
  const result = applyCompEditPlan(loaded, plan, { share: true });
  for (const line of describeCompEdits(plan, result)) console.log(`   ${line}`);

  if (options.expect) {
    const want = (JSON.parse(readFileSync(options.expect, "utf8")) as { taus: { offset: number; duration: number }[] }).taus;
    const got = audioTaus(findComp(result.project, comp));
    const { extra, mismatches } = compareCompTaus(got, want);
    console.log(`\n   vs ${options.expect}: ${want.length} expected, ${got.length} got — ${mismatches.length} differ${extra ? `, ${extra} extra` : ""}`);
    for (const m of mismatches.slice(0, 10)) {
      console.log(`     #${m.index} want ${m.want.offset.toFixed(3)}+${m.want.duration.toFixed(3)} got ${m.got ? `${m.got.offset.toFixed(3)}+${m.got.duration.toFixed(3)}` : "—"}`);
    }
    if (mismatches.length > 10) console.log(`     … and ${mismatches.length - 10} more`);
  }

  // The save gate, in memory — ProjectStore's own check (validateDocumentDeep + lintForSave with the
  // loaded doc as the no-new baseline), so a dry run answers "would this save?" with the code that
  // decides it, and an --apply that would be refused says WHY before the store's one-line error.
  console.log(`\n4. Save gate...`);
  const gate = store.gate(projectId, result.project);
  if (gate.length === 0) {
    console.log(`   clean — no structural errors, no new tau-text-drift`);
  } else {
    console.log(`   ✗ ${gate.length} finding(s) — ProjectStore.save would refuse this:`);
    for (const g of gate) console.log(`     ${g}`);
  }

  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run — pass --apply to save)`);
    if (gate.length > 0) process.exit(1);
    return;
  }
  if (gate.length > 0) {
    store.discard(projectId);
    console.error(`\nNot saved: the save gate failed (above). Fix the spec; --force does not bypass the gate.`);
    process.exit(1);
  }
  if (result.applied.length === 0) {
    store.discard(projectId);
    console.log(`\nNothing to change — no edit given.`);
    return;
  }

  console.log(`\n5. Saving live edit...`);
  await store.save(projectId, result.project, { note: { ops: ["edit-comp"] } });

  // History rows for every removal, derived per step against the project that step saw — recorded
  // only after the save landed, best-effort (a recording failure must never fail the edit).
  const entries: ActionEntry[] = [];
  for (const a of result.applied) {
    try {
      entries.push(...manualEntriesForEdits(a.pre, a.edits, { op: `edit-comp ${a.step.spec.op}`, comp }));
    } catch (err) {
      console.warn(`   (history: couldn't derive rows for ${a.step.spec.op}: ${(err as Error).message})`);
    }
  }
  if (entries.length > 0) {
    try {
      addResolved(projectId, entries);
      console.log(`   Recorded ${entries.length} History ${entries.length === 1 ? "row" : "rows"}.`);
    } catch (err) {
      console.warn(`   (history: couldn't persist ${entries.length} rows: ${(err as Error).message})`);
    }
  }
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
