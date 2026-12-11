/**
 * comp-roundtrip.ts — edit a frozen composition through markdown (docs/comp-roundtrip.md).
 *
 *   descript comp-pull <project> --comp <name> --out <dir|file.md>
 *       Write <file>.md (the comp as `> Speaker:` lines + `## heading` markers) and <file>.map.json
 *       (every word's clip + source time), plus <file>.timed.md (each line with its comp start time,
 *       for finding ear notes). Read-only.
 *
 *   descript comp-push <project> --comp <name> <edited.md> [--map <file.map.json>] [--apply] [--allow-refused]
 *       [--seams <dir> [--seams-base <original.map.json>]]
 *       Diff the edited markdown against the map and compile it into clip edits on the composition:
 *       deletions and trims → kept pieces, reorders → moves, restored lines / words → new clips from
 *       the recording. DRY RUN unless --apply. The dry run replays the whole push in memory and
 *       checks the result reads back as the edited markdown (round trip), that clips the edit didn't
 *       reach are unchanged (preservation), that no word plays from earlier in the recording than
 *       the one before it outside a planned move (source order), and the save gate. Text that is
 *       not on tape is REFUSED; --apply will not save while there are refusals unless
 *       --allow-refused. After a save the project is fetched fresh and the round trip is checked
 *       again against the live document. --seams also writes the would-be cut as a splice-ledger
 *       draft (see comp-seams) so /splice-judge scores the joins before --apply — only when nothing
 *       blocks the push.
 *
 *   descript comp-times <older.map.json> <newer.map.json> [--out file.md]
 *       The older pull's lines with [then → now] comp times: where an ear note taken on an earlier
 *       export plays in the current cut (matched by source time), or "cut". Offline.
 *
 *   descript comp-seams <older.map.json> <newer.map.json> <out-dir>
 *       <out-dir>/draft.md + transcript.md for the splice ledger: the newer pull with a block break
 *       at every cut made since the older pull, and the older pull as its transcript. Offline.
 *       (comp-push --seams <dir> [--seams-base <map>] writes the same for the would-be cut of a
 *       dry run, when the push isn't blocked.)
 *
 * The map defaults to <edited>.map.json, then base.map.json beside the edited file. A map is
 * stale once the comp changes — the push refuses and asks for a fresh pull.
 */

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { soleComposition } from "../lib/pick-comp.js";
import { findComp } from "../lib/comp-edits.js";
import { pullComp, compWordStream, type PullMap } from "../lib/comp-roundtrip/pull.js";
import { planPush, applyPush, firstDiff } from "../lib/comp-roundtrip/push.js";
import { timesAcross, seamView, checkSourceOrder } from "../lib/comp-roundtrip/across.js";
import { formatTimeTenths as fmt } from "../lib/utils.js";

const readMap = (path: string): PullMap => JSON.parse(readFileSync(path, "utf8")) as PullMap;

function writeSeams(dir: string, older: PullMap, newer: PullMap): string {
  const { view, anchor } = seamView(older, newer);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "draft.md"), view);
  writeFileSync(join(dir, "transcript.md"), anchor);
  return join(dir, "draft.md");
}

async function pull(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(3), ["comp", "out"]);
  const [input] = positional;
  if (!input || !options.out) {
    console.error("Usage: descript comp-pull <project> --comp <name> --out <dir|file.md>");
    process.exit(1);
  }
  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId);
  const rc = options.comp ? findComp(project, options.comp) : soleComposition(project.compositions, projectInfo.name);
  const comp = rc.composition.name ?? options.comp;
  const r = pullComp(project, comp);
  store.discard(projectId);
  const out = existsSync(options.out) && statSync(options.out).isDirectory() ? join(options.out, "base.md") : options.out;
  const mapPath = out.replace(/\.md$/, "") + ".map.json";
  writeFileSync(out, r.markdown);
  writeFileSync(mapPath, JSON.stringify(r.map));
  const timedPath = out.replace(/\.md$/, "") + ".timed.md";
  writeFileSync(timedPath, r.timed);
  const lines = r.map.lines.filter((l) => "sp" in l).length;
  console.log(`\nPulled "${comp}" from "${projectInfo.name}": ${r.map.words.length} words, ${lines} lines, ${r.map.taus.length} clips`);
  console.log(`   ${out}\n   ${mapPath}\n   ${timedPath} (comp times, read-only)`);
}

function findMap(edited: string, explicit?: string): string {
  if (explicit) return explicit;
  const own = edited.replace(/\.md$/, "") + ".map.json";
  if (existsSync(own)) return own;
  const base = join(dirname(edited), "base.map.json");
  if (existsSync(base)) return base;
  throw new Error(`no map: pass --map, or keep ${own} / ${base} beside the edited file`);
}

async function push(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(3), ["comp", "map", "seams", "seams-base"]);
  const apply = "apply" in options;
  const allowRefused = "allow-refused" in options;
  const [input, edited] = positional;
  if (!input || !edited) {
    console.error("Usage: descript comp-push <project> --comp <name> <edited.md> [--map <file.map.json>] [--seams <dir> [--seams-base <map>]] [--apply] [--allow-refused]");
    process.exit(1);
  }
  const map = readMap(findMap(edited, options.map));
  const md = readFileSync(edited, "utf8");
  if (options.comp && options.comp !== map.comp) throw new Error(`--comp "${options.comp}" but the map was pulled from "${map.comp}"`);

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { project, projectInfo } = await store.load(projectId, { share: true });
  console.log(`   Project: "${projectInfo.name}" · composition "${map.comp}"`);

  console.log(`\n3. Planning...`);
  const plan = planPush(project, map, md);
  const res = applyPush(project, map, plan, { share: true });
  console.log(`   ${plan.deleted} word(s) deleted · ${plan.restored.length} restored span(s) · ${res.moves} move(s) · ${res.touched.size} clip(s) re-cut · ${res.removed.length} removed · ${res.created.length} created`);
  for (const r of plan.restored) console.log(`   restore ${r.inGap ? "in-line" : "line   "} ${r.sp}: "${r.words.join(" ")}" (source ${fmt(r.s)}–${fmt(r.e)})`);
  for (const h of plan.headingChanges) console.log(`   ⚠ ${h}`);
  if (plan.refusals.length) {
    console.log(`   ✗ ${plan.refusals.length} refused (not applied):`);
    for (const r of plan.refusals) console.log(`     line ${r.ln} ${r.sp}: "${r.words.join(" ")}" — ${r.why}`);
  }
  if (res.listenAt.length) {
    console.log(`   new seams (listen here):`);
    for (const s of res.listenAt) console.log(`     ${fmt(s.at).padStart(7)}  …${s.before} | ${s.after}…`);
  }

  console.log(`\n4. Verify (in memory)...`);
  const v = res.verify;
  console.log(`   round trip:   ${v.streamEqual ? "✓ the result reads back as the edited markdown" : `✗ diverges at word ${v.firstDiff}\n     got:  ${v.ctxGot}\n     want: ${v.ctxWant}`}`);
  console.log(`   preservation: ${v.preservedOk ? "✓ every clip the edit didn't reach is unchanged" : `✗ ${v.preservedBad.length} clip(s) changed outside the edit: ${v.preservedBad.slice(0, 5).join(", ")}`}`);
  console.log(`   headings:     ${v.headingsOk ? `✓ every section marker sits where the md puts it${res.markerMoves ? ` (${res.markerMoves} re-anchored)` : ""}` : `✗ ${v.headingsBad.join("; ")}`}`);
  const order = checkSourceOrder(map, res.pulled, res.moved);
  const back = order.backward.map((b) => `"${b.words}" (${fmt(b.at)})`);
  console.log(`   source order: ${back.length === 0 ? "✓ every word steps forward through the recording (outside planned moves)" : `✗ ${back.length} backward step(s) outside the planned moves — a word matched from the wrong place: ${back.slice(0, 5).join(", ")}`}`);
  if (order.twins.length) console.log(`   ⚠ twin copies: ${order.twins.length} kept run(s) whose identical twin sits right where the tape resumes — check they came from the right sentence: ${order.twins.slice(0, 5).map((t) => `"${t.words}" (${fmt(t.at)})`).join(", ")}`);

  const gate = store.gate(projectId, res.project);
  console.log(`   save gate:    ${gate.length === 0 ? "✓ clean" : `✗ ${gate.length} finding(s)`}`);
  for (const g of gate) console.log(`     ${g}`);

  const blocked = back.length > 0 || gate.length > 0 || !v.streamEqual || !v.preservedOk || !v.headingsOk || (plan.refusals.length > 0 && !allowRefused);
  // the would-be cut's joins for /splice-judge, judged before --apply. Written only for a push that
  // could save, so the ledger never describes a cut that can't happen. The base (default: this
  // push's own map) is what the cuts are measured against — the episode's original pull, so
  // earlier rounds' verdicts carry over.
  if (options.seams && !blocked) {
    const dest = writeSeams(options.seams, options["seams-base"] ? readMap(options["seams-base"]) : map, res.pulled);
    console.log(`   splice view:  ${dest} (+ transcript.md) — /splice-judge it`);
  } else if (options.seams) console.log(`   splice view:  not written — the push is blocked`);

  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run — pass --apply to save)`);
    if (blocked) process.exit(1);
    return;
  }
  if (blocked) {
    store.discard(projectId);
    console.error(`\nNot saved: ${gate.length ? "save gate failed" : !v.streamEqual ? "round trip failed" : !v.preservedOk ? "preservation failed" : !v.headingsOk ? "headings misplaced" : back.length ? "words out of source order (see above)" : "refusals present (--allow-refused to save the rest)"}.`);
    process.exit(1);
  }
  if (res.touched.size === 0 && res.moves === 0 && res.markerMoves === 0) {
    store.discard(projectId);
    console.log(`\nNothing to change.`);
    return;
  }
  console.log(`\n5. Saving live edit...`);
  await store.save(projectId, res.project);

  console.log(`\n6. Verify (live, fresh fetch)...`);
  const check = new ProjectStore(jwt);
  const { project: live } = await check.load(projectId);
  const got = compWordStream(live, map.comp);
  check.discard(projectId);
  const fd = firstDiff(got, plan.expect);
  const ok = fd === got.length && fd === plan.expect.length;
  console.log(`   ${ok ? "✓ live composition reads back as the edited markdown" : `✗ live comp diverges at word ${fd}`}`);
  console.log(`\nPull again before the next push (the map is now stale).`);
  if (!ok) process.exit(1);
}

function times(): void {
  const { positional, options } = parseArgs(process.argv.slice(3), ["out"]);
  const [olderPath, newerPath] = positional;
  if (!olderPath || !newerPath) {
    console.error("Usage: descript comp-times <older.map.json> <newer.map.json> [--out file.md]");
    process.exit(1);
  }
  const older = readMap(olderPath), newer = readMap(newerPath);
  if (older.words.every((w) => w.c === undefined)) throw new Error(`${olderPath} has no comp times — re-pull it (comp-pull writes them since 2026-10-24)`);
  const md = timesAcross(older, newer);
  if (options.out) { writeFileSync(options.out, md); console.log(`wrote ${options.out}`); } else process.stdout.write(md);
}

function seams(): void {
  const [olderPath, newerPath, outDir] = process.argv.slice(3);
  if (!olderPath || !newerPath || !outDir) {
    console.error("Usage: descript comp-seams <older.map.json> <newer.map.json> <out-dir>");
    process.exit(1);
  }
  const dest = writeSeams(outDir, readMap(olderPath), readMap(newerPath));
  console.log(`wrote ${dest} + transcript.md — splice-ledger ${dest} sync`);
}

const sub = process.argv[2];
(sub === "seams" ? Promise.resolve(seams()) : sub === "times" ? Promise.resolve(times()) : sub === "pull" ? pull() : sub === "push" ? push() : Promise.reject(new Error("usage: comp-roundtrip.ts pull|push …"))).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
