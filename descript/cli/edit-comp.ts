#!/usr/bin/env tsx
/**
 * edit-comp.ts — apply a JSON list of composition clip edits, each clip by its id. DRY RUN unless --apply.
 *
 *   descript edit-comp <project> --comp <name> <edits.json>                 # plan + save-gate report, saves nothing
 *   descript edit-comp <project> --comp <name> <edits.json> --apply         # the same, then saves (live edit)
 *   descript edit-comp <project> --comp <name> <edits.json> --expect comp.json   # also diff the result against a tau list
 *   descript edit-comp <project> --comp <name> --list [--range 20-40]       # the clips with their ids (read-only)
 *   descript edit comp …                                                    # same command, spelled as an edit op
 *
 * edits.json is one array, applied in order (full spec: lib/comp-edits.ts):
 *
 *   [{"op":"remove", "clip":["838b7c13","1c3626e0"]},
 *    {"op":"trim",   "clip":"3ac1870b", "edge":"start", "to":"33:29.20"},
 *    {"op":"merge",  "clip":"9277b6f5"},
 *    {"op":"cut",    "s0":"30:04.40", "s1":"30:04.90"},
 *    {"op":"set",    "clip":"f5215a10", "pieces":[["6:11.20", "6:14.90"]]},
 *    {"op":"move",   "clip":["d145e99b"], "before":"3ac1870b"},
 *    {"op":"pause",  "at":"7:37.0", "seconds":0.35},
 *    {"op":"mute",   "spans":[["Ann", "2:10.40", "2:10.80"]]},
 *    {"op":"shorten","spans":[["3ac1870b", "33:31.10", "33:31.90"]]}]
 *
 * A clip is named by its id, as `--list`, `problems show` and every receipt print it; an edit does not
 * change it. `--list` prints them (with `--range a-b`, places in the list, to narrow); a `--list` run
 * with an edits file prints both. A number (`"idx":24`) is the clip's place in `--list`, counted from 0
 * with the spacers and before any edit; `problems` counted otherwise, so it is refused unless
 * `--by-index` says that is what is meant. Times are SOURCE times (audioSegment.offset space, the span
 * column of `--list`): seconds, or m:ss.ss as printed. `cut` takes a source
 * span and lands on whichever clip holds it at apply time. A comp that plays from two sequences
 * has two clocks, so `--list` then tags each clip `[sequence]`, and a span held by clips of both
 * needs `"ref": "<sequence name or ref id>"` (refused without it); a span
 * within a frame of a clip edge becomes an edge trim (both edges: a remove), so no sliver is left.
 * `set` swaps a clip for other source spans — a take swap — with no bound against the neighbours.
 * `move` reorders: the listed clips (in that order) are lifted and reinserted before clip `before`
 * (or `"end"`); the clips are untouched — same ids, spans, text — so a split at the line boundary
 * (`cut`/`set`) comes first when a sentence shares a clip with its neighbour.
 *
 * `pause` puts silence where two clips meet, and what follows plays that much later. `at` is a
 * COMPOSITION time, before any edit of the file, within 0.15 s of the join; or name the clip with
 * `"before"` or `"after"`. It is a gap, a clip with no recording, so the sequence and its tracks are
 * not touched and no word changes. Refused inside a clip or a word, beside a pause that is there
 * already, and outside 0.1–5 s. The dry run shows the words on both sides, the quiet there now and
 * with the pause, the level of each track beside the cut, and whether the room is loud enough near it
 * for a gap to sound like a hole. A silence trim leaves it alone; to take it out, `remove` its clip.
 *
 * `mute` silences stretches of one speaker's track, on that TRACK'S clock (a filler row's span): nothing moves, and it is
 * heard in every composition. `shorten` takes many stretches out at once, each from the clip named: pauses, as one row of
 * History. `descript tidy` writes both.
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
 * `--apply` goes through the editor server when that has the project open (cli/editor-or-direct.ts), as one write:
 * the page follows, and the whole list is one line in its History. Otherwise it saves to Descript itself. Either way
 * the document is the same, and the receipt says which (`way`). A server that is there but ill, busy or
 * refusing ends the command: it never saves behind one.
 *
 * All edits are live once --apply is given. Work on `descript clone` first when unsure. On save, the
 * removals are recorded to FST History (revertible there) like every other CLI edit.
 */

import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { commandFlags, GATE_FLAGS, nowAbout } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { cname } from "../lib/pick-comp.js";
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
import { downloadMediaAudio } from "../lib/descript-api.js";
import { resolveTrackEnergyAsync } from "../lib/audio/resolve-energy.js";
import { acting } from "./acting.js";
import { editorHolding } from "./editor-or-direct.js";
import { compClips, onOpenProject, OtherProject, type Standing } from "./fst-client.js";
import { make } from "./fst-ops.js";
import { gateLiveEdit, saveLiveEdit, type LiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { EXIT, runMain } from "./exit.js";
import { orRefused, Refused } from "../lib/refused.js";
import type { ResolvedProject } from "../lib/types.js";

const USAGE =
  "Usage: descript edit-comp <project> --comp <name> <edits.json> [--by-index] [--expect <comp.json>] [--apply] [--force]\n" +
  "       descript edit-comp <project> --comp <name> --list [--range 20-40]     # the clips with their ids (read-only)";

function parseRange(s: string | undefined): [number, number] | undefined {
  if (!s) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(s);
  if (!m) throw new Error(`--range wants a-b (places in the list), got "${s}"`);
  return [Number(m[1]), Number(m[2])];
}

/** `--expect`: the composition against a list of clips. */
function sayExpected(file: string, project: ResolvedProject, comp: string): void {
  const want = (JSON.parse(readFileSync(file, "utf8")) as { taus: { offset: number; duration: number }[] }).taus;
  const got = audioTaus(findComp(project, comp));
  const { extra, mismatches } = compareCompTaus(got, want);
  console.log(`\n   vs ${file}: ${want.length} expected, ${got.length} got — ${mismatches.length} differ${extra ? `, ${extra} extra` : ""}`);
  for (const m of mismatches.slice(0, 10)) {
    console.log(`     #${m.index} want ${m.want.offset.toFixed(3)}+${m.want.duration.toFixed(3)} got ${m.got ? `${m.got.offset.toFixed(3)}+${m.got.duration.toFixed(3)}` : "—"}`);
  }
  if (mismatches.length > 10) console.log(`     … and ${mismatches.length - 10} more`);
}

function sayClips(project: ResolvedProject, comp: string, range: [number, number] | undefined): void {
  const rc = findComp(project, comp);
  console.log(`\n   #     clip      comp time  source span        dur     words   (the clip is what edits.json names)`);
  // [sequence] column only when the comp plays from more than one (a cut's "ref" names it)
  for (const line of listCompTaus(rc, range, sequenceTagger(project, rc))) console.log(`   ${line}`);
}

/** The list as one write of the editor server, which has the project open: planned there, on the document it holds. */
async function throughEditor(now: Standing, o: { edits: unknown[]; comp?: string; byIndex: boolean; list: boolean; range?: [number, number]; expect?: string }): Promise<void> {
  onOpenProject("edit-comp", now);
  nowAbout({ project: now.projectId });
  console.log(`\nProject "${now.project ?? now.projectId}" is open in the editor: the edits go through it.`);
  const comp = compositionOrExit((now.compositions ?? []).map((name) => ({ name })), o.comp, now.project).name;
  if (o.list) sayClips((await compClips(comp)).project, comp, o.range);
  if (o.edits.length === 0) return console.log("\nNothing to change — no edit given.");
  await acting(comp, {}, async () => {
    const { report = [] } = await make("edit-comp", { comp, edits: o.edits, ...(o.byIndex ? { byIndex: true } : {}) }, "edit-comp");
    for (const line of report) console.log(`   ${line}`);
    if (o.expect) sayExpected(o.expect, (await compClips(comp)).project, comp);
    return { way: "editor" };
  }).catch((e: unknown) => {
    throw e instanceof OtherProject ? new Refused("Nothing was done: the editor has loaded another project since this began. Run it again") : e;
  });
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("edit-comp", { values: ["comp", "range"], reads: ["expect"], booleans: ["apply", "force", "list", "by-index", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const force = "force" in options;
  const list = "list" in options;
  const [input, edits] = positional;
  const editsPath = edits && inputPath(edits);
  if (!input || (!editsPath && !list)) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }

  // Parse the file before touching the network — a typo in the spec should fail in a millisecond.
  const raw: unknown = editsPath ? JSON.parse(readFileSync(editsPath, "utf8")) : [];
  const specs = parseCompEditSpecs(raw);
  const range = parseRange(options.range);

  const saves = apply && !!editsPath;
  const here = (now: Standing) => throughEditor(now, { edits: raw as unknown[], comp: options.comp, byIndex: "by-index" in options, list, range, expect: options.expect });
  const open = saves ? await editorHolding(input) : null;
  if (open) return here(open);
  const { jwt, projectId } = await resolveProjectId(input);
  // named by its name, it is only known now; and else this looks again at the last moment before the return gate, which may save
  const openNow = saves ? await editorHolding(projectId) : null;
  if (openNow) return here(openNow);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  // share: true — every step goes through applyEdits' immer path (replaceTau), so the diff on save
  // is the structural-sharing fast path (see ProjectStore.load).
  const { store, project: loaded, projectInfo, target: { rc, comp, plan } } = await openLive(jwt, projectId, {
    apply, force, share: true,
    gate: !!editsPath, // a listing writes nothing, so nor may the gate
    resolve: async (project, { name }) => {
      const found = compositionOrExit(project.compositions, options.comp, name);
      // how loud it is where a pause goes, for the report
      const energy = specs.some((s) => s.op === "pause") ? await resolveTrackEnergyAsync(project, { fetcher: (guid) => downloadMediaAudio(jwt, projectId, guid) }) : [];
      return { rc: found, comp: cname(found), plan: orRefused(() => planCompEdits(project, cname(found), specs, { byIndex: "by-index" in options, energy })) };
    },
  });
  console.log(`   Project: "${projectInfo.name}"`);

  console.log(`   Composition: "${comp}" (${audioTaus(rc).length} audio taus)`);

  if (list) {
    sayClips(loaded, comp, range);
    if (!editsPath) {
      store.discard(projectId);
      return;
    }
  }

  console.log(`\n3. Planning ${specs.length} edit(s)...`);
  const result = applyCompEditPlan(loaded, plan, { share: true });
  for (const line of describeCompEdits(plan, result)) console.log(`   ${line}`);

  if (options.expect) sayExpected(options.expect, result.project, comp);

  const edit: LiveEdit = {
    store, projectId, project: result.project, apply, step: 4, way: "direct",
    note: { ops: ["edit-comp"] },
    ...(result.applied.length === 0 ? { nothing: "Nothing to change — no edit given." } : {}),
    // rows for every removal, derived per step against the project that step saw
    history: result.applied.map(({ pre, edits, step }) => ({ op: `edit-comp ${step.spec.op}`, comp, pre, edits, ...(step.rowsAs ? { rowsAs: step.rowsAs } : {}) })),
  };
  if (!gateLiveEdit(edit)) return;
  if (await editorHolding(projectId)) throw new Refused("Nothing was saved: the editor has opened this project while the edits were worked out. Run it again, and they go through it");
  if (!(await saveLiveEdit(edit))) return;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
