/**
 * comp-roundtrip.ts — edit a frozen composition through markdown (docs/comp-roundtrip.md).
 *
 *   descript comp-pull <project> --comp <name> --out <dir|file.md>
 *       Write <file>.md (the comp as `> Speaker:` lines + `## heading` markers) and <file>.map.json
 *       (every word's clip + source time), plus <file>.timed.md (each line with its comp start time,
 *       for finding ear notes). When an episode's data.toml names the project and has an
 *       unlabelled sequence, that one's lines are written bare, as the draft has them. Read-only.
 *
 *   descript comp-push <project> --comp <name> <edited.md> [--map <file.map.json>] [--apply] [--allow-refused]
 *       [--seams <dir> [--seams-base <original.map.json>]]
 *       Diff the edited markdown against the map and compile it into clip edits on the composition:
 *       deletions and trims → kept pieces, reorders → moves, restored lines / words → new clips from
 *       the recording, `##` lines → the composition's whole set of markers. DRY RUN unless --apply. The dry run replays the whole push in memory and
 *       checks the result reads back as the edited markdown (round trip), that clips the edit didn't
 *       reach are unchanged (preservation), and the save gate. Text that is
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
 *   descript apply [<episode folder> | <data.toml> | <episode number>] [--composition <name>] [--restore] [--apply] [--seams <dir>]
 *       The same push, from the episode's OWN draft (lib/comp-roundtrip/from-draft.ts): the
 *       composition is pulled in memory for the map, and the draft is read as what it should
 *       play. No second markdown and no map file. This is how a draft change reaches a FROZEN
 *       composition (lib/episode/stage.ts), where `build --replace` would throw away the work
 *       done on it. The composition's headings become the draft's: added, taken out, moved and
 *       reworded. Fillers the draft keeps and the composition has cut stay cut. When the
 *       composition was edited since the two were last in step (lib/episode/step-record.ts), it is
 *       refused, with what was edited: `descript pull` takes that into the draft, and --restore
 *       undoes it. With no record of the two in step, words the draft has that the composition does
 *       not play need --restore (they may be a cut made by ear). A line that is
 *       text in the composition needs no flag: it has no recording yet, and gets it. A line that goes in
 *       plays the take a build would use, or its {@t} names. DRY RUN unless --apply, with the same
 *       in-memory replay and checks as comp-push.
 *
 * The map defaults to <edited>.map.json, then base.map.json beside the edited file. A map is
 * stale once the comp changes — the push refuses and asks for a fresh pull.
 */

import { adviceFrom } from "../lib/command-line.js";
import { cutFromSources, pairNamed } from "../lib/episode/pointers.js";
import { staleSource, staleText } from "../lib/episode/chain-check.js";
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { inputPath, outputPath } from "./typed-path.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { cname } from "../lib/pick-comp.js";
import { clipName } from "../lib/clip-name.js";
import { pullComp, compWordStream, type PullMap } from "../lib/comp-roundtrip/pull.js";
import { planDraft, type DraftPlan } from "../lib/comp-roundtrip/apply-draft.js";
import { pullBare } from "../lib/comp-roundtrip/pull-bare.js";
import { takeTimes } from "../lib/build/repeats.js";
import { inStep, notPlayed, pullComposition, sourceTexts, type ApartClip, type Pull } from "../lib/episode/comp-plays.js";
import { episodeComposition, openEpisode, sourcesOfProject } from "./open-episode.js";
import type { GuessedLine } from "../lib/episode/takes.js";
import { readRecord, sinceRecord, writeRecord } from "../lib/episode/step-record.js";
import { needsPull } from "../lib/episode/three-way.js";
import { editedByHand, guessNotes, NO_RECORD, pullNotes } from "./check-rows.js";
import { compositionStage } from "../lib/episode/stage.js";
import type { ResolvedProject } from "../lib/types.js";
import { describeHeading } from "../lib/comp-roundtrip/headings.js";
import { planPush, applyPush, firstDiff, type PushPlan, type PushResult } from "../lib/comp-roundtrip/push.js";
import { timesAcross, seamView, twinCopies } from "../lib/comp-roundtrip/across.js";
import { formatTimeHundredths as fmtHundredths, formatTimeTenths as fmt } from "../lib/utils.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { newRoughJoins } from "./rough-joins.js";
import { EXIT, runMain } from "./exit.js";

/** A file (a map, a data.toml) says which composition an edit goes to: that very name, ignoring
 *  case at most. A name nobody typed is not matched by part: after a rename it could mean another. */
function recordedComp(project: ResolvedProject, name: string, by: string): void {
  const rc = compositionOrExit(project.compositions, name);
  if (cname(rc).toLowerCase() !== name.toLowerCase()) throw new Error(`${by} names composition "${name}", which the project does not have (nearest: "${cname(rc)}")`);
}

const readMap = (path: string): PullMap => JSON.parse(readFileSync(path, "utf8")) as PullMap;

function writeSeams(dir: string, older: PullMap, newer: PullMap): string {
  const { view, anchor } = seamView(older, newer);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "draft.md"), view);
  writeFileSync(join(dir, "transcript.md"), anchor);
  return join(dir, "draft.md");
}

/** The three files of a pull for `--out <dir|file.md>`. A folder (one that exists, a name ending in
 *  a slash, or one with no extension) holds base.md; any other name is the markdown file itself. */
export function pullPaths(out: string, isDirectory: boolean): { out: string; mapPath: string; timedPath: string } {
  const file = isDirectory || /[\\/]$/.test(out) || !extname(out) ? join(out, "base.md") : out;
  const stem = file.replace(/\.md$/, "");
  return { out: file, mapPath: `${stem}.map.json`, timedPath: `${stem}.timed.md` };
}

/** What a pull says it read. `descript live-walk` reads this line, and those of the next three. */
export const pulledLine = (comp: string, project: string, map: Pick<PullMap, "words" | "lines" | "taus">): string =>
  `Pulled "${comp}" from "${project}": ${map.words.length} words, ${map.lines.filter((l) => "sp" in l).length} lines, ${map.taus.length} clips`;

/** What a push does to the clips. */
export const planLine = (plan: Pick<PushPlan, "deleted" | "restored">, res: Pick<PushResult, "moves" | "touched" | "removed" | "created">): string =>
  `   ${plan.deleted} word(s) deleted · ${plan.restored.length} restored span(s) · ${res.moves} move(s) · ${res.touched.size} clip(s) re-cut · ${res.removed.length} removed · ${res.created.length} created`;

/** The headings a push changes. */
export const headingLines = (headings: PushResult["headings"]): string[] =>
  headings.length ? [`   ${headings.length} heading(s) made the draft's:`, ...headings.map((h) => `     ${describeHeading(h)}`)] : [];

const saidOn = (l: { line: number; words: string[] }): string => `line ${l.line}: "${l.words.join(" ").slice(0, 110)}"`;

/** What apply says of a new line whose place is a guess (`offeredTakes` in lib/episode/live-walk.ts reads it). */
export const guessLine = (g: GuessedLine): string => `   ⚠ ${guessNotes([g])[0].trim()}`;

/** The refusal of a draft with new or pinned lines that are nowhere on the tape. */
export const unplacedLines = (unplaced: DraftPlan["asPush"]["unplaced"]): string[] => [
  `\n${unplaced.length} line(s) found nowhere on the tape:`,
  ...unplaced.map((u) => `   ${saidOn(u)}\n      ${u.why}`),
  `Nothing written. Fix the words.`,
];

/** The refusal of a draft that does not say, at its place, what a clip of no sequence is heard saying. */
export const unsaidLines = (unsaid: readonly ApartClip[], at: { draft: string; comp: string; projectId: string }): string[] => [
  `\n${unsaid.length} clip(s) of "${at.comp}" play a recording directly, and no line of ${at.draft} says one at its place, by its speaker, whole:`,
  ...unsaid.map((a) => `   ${clipName(a.tau)}: "${a.text.slice(0, 110)}"`),
  `Nothing written: \`apply\` neither takes such a clip out nor moves or trims it. To cut one, put [{"op":"remove","clip":["${clipName(unsaid[0].tau)}"]}] in a file and run ${adviceFrom("apply")("edit-comp", at.projectId, { more: ["<edits.json>"], flags: { comp: at.comp } })}, then apply again. To keep it, give the draft its line where it is heard.`,
];

async function pull(rest: string[]): Promise<void> {
  const { positional, options } = commandFlags("comp-pull", { values: ["comp"], writes: ["out"] }, rest);
  const [input] = positional;
  if (!input || !options.out) {
    console.error("Usage: descript comp-pull <project> --comp <name> --out <dir|file.md>");
    process.exit(EXIT.error);
  }
  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId);
  const rc = compositionOrExit(project.compositions, options.comp, projectInfo.name);
  const comp = cname(rc);
  const sources = sourcesOfProject(projectId);
  const own = pullComp(project, comp);
  const r = sources ? await pullBare(project, own, sources) : own;
  store.discard(projectId);
  const { out, mapPath, timedPath } = pullPaths(options.out, existsSync(options.out) && statSync(options.out).isDirectory());
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, r.markdown);
  writeFileSync(mapPath, JSON.stringify(r.map));
  writeFileSync(timedPath, r.timed);
  console.log(`\n${pulledLine(comp, projectInfo.name, r.map)}`);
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

async function push(rest: string[]): Promise<void> {
  const { positional, options } = commandFlags("comp-push", { values: ["comp"], reads: ["map", "seams-base"], writes: ["seams"], booleans: ["apply", "allow-refused", ...GATE_FLAGS] }, rest);
  const apply = "apply" in options;
  const allowRefused = "allow-refused" in options;
  const [input, typed] = positional;
  const edited = typed && inputPath(typed);
  if (!input || !edited) {
    console.error("Usage: descript comp-push <project> --comp <name> <edited.md> [--map <file.map.json>] [--seams <dir> [--seams-base <map>]] [--apply] [--allow-refused]");
    process.exit(EXIT.error);
  }
  const map = readMap(findMap(edited, options.map));
  const md = readFileSync(edited, "utf8");

  const { jwt, projectId } = await resolveProjectId(input);
  const { store, project } = await loadChecked(jwt, projectId, apply, (p, name) => {
    const named = options.comp ? cname(compositionOrExit(p.compositions, options.comp)) : map.comp;
    if (named !== map.comp) throw new Error(`--comp "${named}" but the map was pulled from "${map.comp}"`);
    recordedComp(p, map.comp, "the map");
    console.log(`   Project: "${name}" · composition "${map.comp}"`);
  });
  await planVerifySave({ jwt, projectId, store, project, map, plan: planPush(project, map, md), apply, allowRefused, seams: options.seams, seamsBase: options["seams-base"], op: "comp-push" });
}

/** The project an edit goes to, once `check` has passed it: it throws or exits when the edit names the
 *  wrong composition. */
async function loadChecked(jwt: string, projectId: string, apply: boolean, check: (project: ResolvedProject, name: string) => void) {
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  return openLive(jwt, projectId, { apply, share: true, resolve: (p, { name }) => check(p, name) });
}

interface PushRun {
  jwt: string;
  projectId: string;
  store: ProjectStore;
  project: ResolvedProject;
  map: PullMap;
  plan: PushPlan;
  apply: boolean;
  allowRefused: boolean;
  seams?: string;
  seamsBase?: string;
  /** what the commit says made it (lib/commit-note.ts) */
  op: string;
  /** what to say of the would-be result, once it is known, and why it is not to be saved */
  ofResult?: (res: PushResult) => Promise<{ lines: string[]; refusals: string[] }>;
  /** printed after a save in place of the stale-map reminder */
  afterSave?: () => void;
}

const describeRefusal = (r: PushPlan["refusals"][number]): string => (r.words.length ? `line ${r.ln} ${r.sp}: "${r.words.join(" ")}" — ${r.why}` : r.why);

/** What a planned push came to, before the save gate: the verify report as printed, the reasons not
 *  to save it, and whether it changes nothing. `plan` and `res` are planPush's and applyPush's;
 *  `twins` is twinCopies'. Knows nothing of the project, or of what the gate will say. */
export function pushVerdict(
  plan: Pick<PushPlan, "refusals">,
  res: Pick<PushResult, "verify" | "headings" | "touched" | "moves">,
  twins: ReturnType<typeof twinCopies>,
  allowRefused: boolean,
): { lines: string[]; refusals: string[]; unchanged: boolean } {
  const lines: string[] = [];
  const v = res.verify;
  lines.push(`   round trip:   ${v.streamEqual ? "✓ the result reads back as the edited markdown" : `✗ diverges at word ${v.firstDiff}\n     got:  ${v.ctxGot}\n     want: ${v.ctxWant}`}`);
  lines.push(`   preservation: ${v.preservedOk ? "✓ every clip the edit didn't reach is unchanged" : `✗ ${v.preservedBad.length} clip(s) changed outside the edit: ${v.preservedBad.slice(0, 5).join(", ")}`}`);
  const spans = (ds: typeof v.doubled) => ds.slice(0, 5).map((d) => `${fmtHundredths(d.s)}–${fmtHundredths(d.e)}`).join(", ");
  lines.push(`   doubled audio: ${v.doubled.length === 0 ? `✓ no clip ${v.doubledBefore.length ? "newly " : ""}replays audio the clip beside it plays` : `✗ ${v.doubled.length} stretch(es) of the recording would play twice in a row — a restored span over audio the clip beside it already plays: ${spans(v.doubled)}`}`);
  if (v.doubledBefore.length) lines.push(`   ⚠ ${v.doubledBefore.length} stretch(es) of the recording played twice in a row before this edit too, and still do: ${spans(v.doubledBefore)}`);
  lines.push(`   headings:     ${v.headingsOk ? `✓ the composition's are the md's${res.headings.length ? ` (${res.headings.length} put right)` : ""}` : `✗ ${v.headingsBad.join("; ")}`}`);
  if (twins.length) lines.push(`   ⚠ twin copies: ${twins.length} kept run(s) whose identical twin sits right where the tape resumes — check they came from the right sentence: ${twins.slice(0, 5).map((t) => `"${t.words}" (${fmt(t.at)})`).join(", ")}`);
  return {
    lines,
    refusals: [
      ...(!v.streamEqual ? ["round trip failed"] : []),
      ...(!v.preservedOk ? ["preservation failed"] : []),
      ...(v.doubled.length > 0 ? ["audio played twice (see above)"] : []),
      ...(!v.headingsOk ? ["headings misplaced"] : []),
      ...(plan.refusals.length > 0 && !allowRefused ? ["refusals present (--allow-refused to save the rest)"] : []),
    ],
    unchanged: res.touched.size === 0 && res.moves === 0 && res.headings.length === 0,
  };
}

/** The push itself, shared by `comp-push` (an edited pull + its map) and `apply` (the episode's
 *  own draft, map pulled in memory): replay in memory, verify, gate, and save on --apply.
 *  Returns whether anything was saved. */
async function planVerifySave({ jwt, projectId, store, project, map, plan, apply, allowRefused, seams, seamsBase, op, ofResult, afterSave }: PushRun): Promise<boolean> {
  console.log(`\n3. Planning...`);
  const res = applyPush(project, map, plan, { share: true });
  console.log(planLine(plan, res));
  for (const r of plan.restored) console.log(`   restore ${r.adjacent ? "edge   " : r.inGap ? "in-line" : "line   "} ${r.sp}: "${r.words.join(" ")}" (source ${fmt(r.s)}–${fmt(r.e)})`);
  if (plan.dropTexts.length) console.log(`   ${plan.dropTexts.length} text clip(s) replaced by their recording`);
  for (const line of headingLines(res.headings)) console.log(line);
  if (plan.refusals.length) {
    console.log(`   ✗ ${plan.refusals.length} refused (not applied):`);
    for (const r of plan.refusals) console.log(`     ${describeRefusal(r)}`);
  }
  if (res.listenAt.length) {
    console.log(`   new seams (listen here):`);
    for (const s of res.listenAt) console.log(`     ${fmt(s.at).padStart(7)}  …${s.before} | ${s.after}…`);
  }

  console.log(`\n4. Verify (in memory)...`);
  const verdict = pushVerdict(plan, res, twinCopies(map, res.pulled), allowRefused);
  for (const line of verdict.lines) console.log(line);
  if (!verdict.unchanged) for (const line of (await newRoughJoins(project, res.project, map.comp, projectId)).lines) console.log(`   ${line}`);
  const asked = ofResult ? await ofResult(res) : { lines: [], refusals: [] };
  for (const line of asked.lines) console.log(line);

  const saved = await finishLiveEdit({
    store, projectId, project: res.project, apply,
    note: { ops: [op] },
    refusals: [...verdict.refusals, ...asked.refusals],
    // trims, cuts and restored spans have rows; a clip moved to another place has none, and then nor has the push
    history: res.steps.map(({ pre, edits }) => ({ op, comp: map.comp, pre, edits })),
    wholeOnly: true,
    ...(verdict.unchanged ? { nothing: "Nothing to change." } : {}),
    // the would-be cut's joins for /splice-judge, judged before --apply. Written only for a push that
    // could save, so the ledger never describes a cut that can't happen. The base (default: this
    // push's own map) is what the cuts are measured against — the episode's original pull, so
    // earlier rounds' verdicts carry over.
    onVerdict: (refused) => {
      if (seams && !refused) console.log(`   splice view:  ${writeSeams(seams, seamsBase ? readMap(seamsBase) : map, res.pulled)} (+ transcript.md) — /splice-judge it`);
      else if (seams) console.log(`   splice view:  not written — the push is blocked`);
    },
  });
  if (!saved) return false;

  console.log(`\n5. Verify (live, fresh fetch)...`);
  const check = new ProjectStore(jwt);
  const { project: live } = await check.load(projectId);
  const got = compWordStream(live, map.comp);
  check.discard(projectId);
  const fd = firstDiff(got, plan.expect);
  const ok = fd === got.length && fd === plan.expect.length;
  console.log(`   ${ok ? "✓ live composition reads back as the edited markdown" : `✗ live comp diverges at word ${fd}`}`);
  if (afterSave) afterSave();
  else console.log(`\nPull again before the next push (the map is now stale).`);
  if (!ok) process.exit(EXIT.partial);
  return true;
}

/** descript apply: the episode's own draft → its composition, in place. */
export async function applyDraft(rest: string[]): Promise<void> {
  const { positional, options } = commandFlags("apply", { values: ["composition"], writes: ["seams"], booleans: ["apply", "restore", ...GATE_FLAGS] }, rest);
  const apply = "apply" in options;
  const ptr = openEpisode(positional[0]);
  const pair = episodeComposition(ptr, options.composition);
  const rel = (p: string) => relative(ptr.episodeDir, p) || p;
  const at = pairNamed(ptr, pair), say = adviceFrom("apply"), pullIt = say("pull", at.episode, { flags: { composition: at.comp } });
  console.log(`Episode: ${ptr.dataToml}\n         ${rel(pair.draft)} → composition "${pair.name}"`);

  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { store, project } = await loadChecked(jwt, projectId, apply, (p, name) => {
    console.log(`   Project: "${name}" · composition "${pair.name}"`);
    recordedComp(p, pair.name, ptr.dataToml);
  });

  // A composition nothing has touched since its build is better served by a rebuild: the
  // build places every edge with the whole draft in view, where a push cuts at gap midpoints.
  const log = await store.commitLog(projectId);
  const stage = compositionStage(log, pair.name);
  if (stage.state === "rebuildable") console.log(`   note: "${pair.name}" is still draft-led; ${say("build", projectId, { flags: { draft: pair.draft, name: pair.name, replace: true } })} would rebuild it whole (and then rerun: ${stage.rerun.join(", ") || "nothing"}). Applying in place keeps it as it is and freezes it.`);

  const sources = sourceTexts(ptr), draft = readFileSync(pair.draft, "utf8");
  const stale = sources && cutFromSources(ptr, pair) ? staleSource(project.doc, sources) : undefined;
  if (stale) {
    store.discard(projectId);
    console.error(staleText(stale, say("sync", at.episode)));
    process.exit(EXIT.error);
  }
  let left: Pull | undefined; // what a pull would say of the result
  const recorded = sources && readRecord(ptr, pair.name);
  let planned: DraftPlan;
  try {
    planned = await planDraft(project, sources ?? ptr.sources, pair.name, draft, recorded);
  } catch (e) {
    store.discard(projectId);
    throw e;
  }
  const { map, asPush, plan } = planned;
  if (planned.pull) for (const n of pullNotes(planned.pull, at)) console.log(n);
  if (planned.unsaid.length) {
    store.discard(projectId);
    for (const line of unsaidLines(planned.unsaid, { draft: rel(pair.draft), comp: pair.name, projectId })) console.error(line);
    process.exit(EXIT.refused);
  }
  if (planned.inStep) {
    store.discard(projectId);
    writeRecord(ptr, pair.name, draft);
    console.log(`\nIn step already: "${pair.name}" plays what ${rel(pair.draft)} says. Nothing to change.`);
    return;
  }
  // Whose the differences are, by the draft the two were last in step with. No use of it where a
  // pull cannot be asked (a transcript that is not its sequence's text).
  const told = planned.pull !== undefined && recorded !== undefined;
  if (told && sources && !("restore" in options)) {
    const s = await sinceRecord(project.doc, sources, pair.name, recorded, draft);
    if (needsPull(s.moved)) {
      store.discard(projectId);
      for (const line of editedByHand(s, { draft: rel(pair.draft), at })) console.error(line);
      process.exit(EXIT.refused);
    }
  }

  console.log(`   ${asPush.differences} place(s) where the draft differs from what the composition plays`);
  if (asPush.unknownSpeakers.length) console.log(`   ⚠ speaker(s) the composition has no words from: ${asPush.unknownSpeakers.join(", ")} (their lines are matched as written)`);
  if (asPush.fillersLeft) console.log(`   ${asPush.fillersLeft} place(s) where the draft keeps fillers the composition has cut: left cut`);

  for (const a of asPush.added) console.log(`   + new, ${saidOn(a)} (take at ${fmt(a.at)})`);
  for (const a of asPush.retakes) console.log(`   another take for ${saidOn(a)} (at ${fmt(a.at)}, as its {@t} says)`);
  for (const r of planned.saidAgain) console.log(`   ⚠ line ${r.line} is said again (at ${takeTimes(r.takes)}) with no {@t}: the closest take goes in. ${say("pins", at.episode)} pins it to the last`);
  for (const g of planned.guessed) console.log(guessLine(g));
  if (asPush.unplaced.length) {
    store.discard(projectId);
    for (const line of unplacedLines(asPush.unplaced)) console.error(line);
    process.exit(EXIT.refused);
  }

  // Words the draft has and the composition does not play mean one of two things, and with no
  // record only the editor knows which: a line brought back on purpose, or a cut made by ear in the
  // composition that the draft has not been told about yet. Applying the second kind puts
  // the cut words back. So it is asked for by name. A line that is text in the composition is
  // not one of these: nobody cut it, it has no recording yet.
  if (!told && asPush.restores.length && !("restore" in options)) {
    store.discard(projectId);
    console.error(`\nThe draft has ${asPush.restores.length} stretch(es) the composition does not play:`);
    for (const r of asPush.restores.slice(0, 12)) console.error(`   ${r.sp}: "${r.words.join(" ").slice(0, 110)}"`);
    if (asPush.restores.length > 12) console.error(`   … and ${asPush.restores.length - 12} more`);
    console.error(`If they were cut from the composition (by ear, in FST): ${pullIt} first, so the draft knows, then make your draft edit again.\nIf they are new, or you are bringing them back from the recording: ${say("apply", at.episode, { flags: { composition: at.comp, restore: true } })}.\n${NO_RECORD}`);
    process.exit(EXIT.refused);
  }

  // No --allow-refused here: a draft only partly applied leaves the two out of step again.
  const saved = await planVerifySave({
    jwt, projectId, store, project, map, plan, apply, allowRefused: false, seams: options.seams, op: "apply",
    // the relation check and pull ask, asked of the result: the words are the round trip's to answer, the takes are not
    ofResult: async (res) => {
      if (!planned.pull || !sources) return { lines: [], refusals: [] };
      left = await pullComposition(structuredClone(res.project.doc), sources, pair.name, draft);
      // The round trip asks whether the plan was carried out; this asks the draft itself, so a plan that misread it is caught.
      const wrong = notPlayed(left);
      const refusals = wrong.length ? [`the result would not play the draft at line ${wrong.map((c) => c.line).join(", ")} (see "in step" above)`] : [];
      if (inStep(left)) return { lines: [`   in step:      ✓ check will pass and a pull would change nothing`], refusals };
      return { refusals, lines: [`   in step:      ✗ not yet. Run ${pullIt} after this: it would write`, ...left.headings.map((h) => `                 ${describeHeading(h)}`), ...left.changes.flatMap((c) => c.after.map((a) => `                 line ${c.line}: ${a.slice(0, 60)}${a.length > 60 ? ` […] ${a.slice(-24)}` : ""}`))] };
    },
    afterSave: () => console.log(left && !inStep(left) ? `\nRun ${pullIt} now: a line above plays a take its words alone do not name, and the pull writes the {@t}.` : `\nThe composition now plays the draft. ${say("check", at.episode)} confirms it; a pass like redact-bleeds or silence may be worth running again on the new seams.`),
  });
  if (saved && left) writeRecord(ptr, pair.name, left.draft);
}

function times(rest: string[]): void {
  const { positional, options } = commandFlags("comp-times", { writes: ["out"] }, rest);
  const [olderPath, newerPath] = positional.map(inputPath);
  if (!olderPath || !newerPath) {
    console.error("Usage: descript comp-times <older.map.json> <newer.map.json> [--out file.md]");
    process.exit(EXIT.error);
  }
  const older = readMap(olderPath), newer = readMap(newerPath);
  if (older.words.every((w) => w.c === undefined)) throw new Error(`${olderPath} has no comp times — re-pull it (comp-pull writes them since 2026-10-24)`);
  const md = timesAcross(older, newer);
  if (options.out) { writeFileSync(options.out, md); console.log(`wrote ${options.out}`); } else process.stdout.write(md);
}

function seams(rest: string[]): void {
  const [older, newer, outDir] = commandFlags("comp-seams", {}, rest).positional;
  if (!older || !newer || !outDir) {
    console.error("Usage: descript comp-seams <older.map.json> <newer.map.json> <out-dir>");
    process.exit(EXIT.error);
  }
  const dest = writeSeams(outputPath(outDir), readMap(inputPath(older)), readMap(inputPath(newer)));
  console.log(`wrote ${dest} + transcript.md — splice-ledger ${dest} sync`);
}

const VERBS: Record<string, (rest: string[]) => void | Promise<void>> = { pull, push, apply: applyDraft, times, seams };

export async function main([verb = "", ...rest]: string[] = process.argv.slice(2)): Promise<void> {
  if (!Object.hasOwn(VERBS, verb)) throw new Error("usage: comp-roundtrip.ts pull|push|apply|times|seams …");
  await VERBS[verb](rest);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
