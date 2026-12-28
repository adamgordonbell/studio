#!/usr/bin/env tsx
/**
 * tidy.ts — the clean-up pass over an edited talk, start to end: where it stands, the ums and uhs, the likes and rights
 * somebody has judged, the pauses those leave too long.
 *
 *   descript tidy <project | episode> --comp <name>                       # DRY RUN: where it stands, and what each step would do
 *   descript tidy <project | episode> --comp <name> --judge <file.md>     # also write the page to judge the likes and rights from
 *   descript tidy <project | episode> --comp <name> --mute <ids.json>     # with the ids judged to go: what they leave behind too
 *   descript tidy <project | episode> --comp <name> --mute <ids.json> --apply    # save each step as its own commit and History run
 *     [--sequence <name>]   where two sequences play the same recordings
 *     [--no-sync]           with --apply: leave the episode's files for `descript sync`
 *
 * The steps, in this order (docs/tidy.md says why):
 *   1. um and uh with quiet before them, muted. No reading.
 *   2. the likes and rights named in --mute, muted. The judge is whoever reads the page: a person, or the model that runs
 *      this command. Nothing here calls one. docs/filler-rubric.md is what to go by, and is printed at the top of the page.
 *   3. a pause over 1.3 s that has one of those mutes in it, shortened to 1 s. No other pause is touched.
 * Then the composition is linted again, and every Problems row that was not there before is listed; a trim that would
 * make one is left out. Slivers are listed with what `edit resolve-slivers` would do, and not touched: the undo of that is
 * not proven exact (lib/fst/fix-ops.ts).
 *
 * It opens the project itself, not through the editor, so any episode can be done while the editor has another. Each step
 * is planned on what the one before it left; a step whose undo does not give everything back is not made.
 *
 * Exit codes: 0 done, or nothing to do; 1 refused (a dry run: the save would be); 2 the command could not be read, or
 * failed; 3 some of the ids were left out; 4 the return gate.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AudioFetcher, EnergyMap } from "../lib/audio/audio-energy.js";
import { resolveProjectEnergy, resolveTrackEnergyAsync, trackMeta, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { commandLine } from "../lib/command-line.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import { readBaseline, usualFor } from "../lib/filler-baseline.js";
import { castOf, ratesOf, spokenOf } from "../lib/filler-density.js";
import { mutesOf } from "../lib/filler-mutes.js";
import { delta, knownRow } from "../lib/fst/delta.js";
import { stampFindings } from "../lib/fst/finding-stamp.js";
import { ignoredIn, readIgnores, type IgnoreEntry } from "../lib/fst/ignores.js";
import { lintRows } from "../lib/fst/panel-rows.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { stampRun } from "../lib/fst/run-check.js";
import { NotPlanned, planWrite } from "../lib/fst/write-plan.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import type { OpLabel, WriteRequest } from "../lib/fst/write-request.js";
import { silenceTilesByRef } from "../lib/label-lift.js";
import { labelNotes, labelsDirFor, labelsToDecide, readTrackLabelsByName } from "../lib/labels.js";
import { liveRules, runLint } from "../lib/lint/index.js";
import type { Issue } from "../lib/lint/types.js";
import { cname, requireComposition } from "../lib/pick-comp.js";
import { heardIn, type HeardWord } from "../lib/plays.js";
import { saidOf, severalRows, withIds, type IdRow } from "../lib/problem-loop.js";
import { RELABEL_HINT } from "../lib/relabel-hint.js";
import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { computeAdoptRollupEdits } from "../lib/sequence-breaks.js";
import { Refused } from "../lib/refused.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { beforeTrims, judgePage, planMutes, planTrims, rateLines, TOO_LONG, type Stretch } from "../lib/tidy.js";
import type { ResolvedProject } from "../lib/types.js";
import { formatTimeTenths } from "../lib/utils.js";
import { EXIT, runMain, type Exit } from "./exit.js";
import { commandFlags, filledIn, GATE_FLAGS } from "./flags.js";
import { idsIn } from "./ids-file.js";
import { narrowTo } from "./lint-project.js";
import { notWhollyUndone } from "./live-edit.js";
import { dataTomlOfProject, openEpisodeIfNamed } from "./open-episode.js";
import { openLive } from "./open-live.js";
import { rowId } from "./problem-rows.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";

const RUBRIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../docs/filler-rubric.md");

/** A composition as it is heard, and what the lint says of it. */
export interface Look { project: ResolvedProject; mix: EnergyMap; tracks: TrackEnergy[]; issues: Issue[]; notRun: string[]; words: HeardWord[]; rows: IdRow[] }

export async function lookAt(project: ResolvedProject, comp: string, o: { projectId: string; fetcher: AudioFetcher; ignores: IgnoreEntry[] }): Promise<Look> {
  const rc = requireComposition(project.compositions, comp), { doc } = project;
  const refs = new Set(rc.taus.flatMap((t) => (t.audioSegment?.mediaRefId ? [t.audioSegment.mediaRefId] : [])));
  const mix = await resolveProjectEnergy(project, refs, o), tracks = await resolveTrackEnergyAsync(project, o);
  const { issuesByRule, notRun } = runLint(narrowTo(doc, rc.composition.id), liveRules, { whole: doc, mix, tracks, projectId: o.projectId, scope: project.scope });
  const issues = [...issuesByRule.values()].flat();
  stampFindings(issues, project);
  const absorbTiles = tilesOf(project, tracks, o.projectId);
  const { issues: list } = lintRows({ project, comp: rc, compName: comp, issues, absorbTiles, ignores: o.ignores, log: [], revertPlan: () => ({ ok: false, reason: "not asked" }), questions: [] });
  const open = list.filter((r) => !r.mark), clip = (r: (typeof open)[number]) => r.tauId;
  return { project, mix, tracks, issues, notRun: [...notRun.keys()], words: heardIn(project, comp).words, rows: withIds(open, rowId, severalRows(open, rowId), clip) };
}
const tilesOf = (project: ResolvedProject, tracks: readonly TrackEnergy[], projectId: string) =>
  silenceTilesByRef(project, tracks.map((track) => ({ track, tilings: labelsToDecide(readTrackLabelsByName(project, track.name, labelsDirFor(projectId))).tilings })));

const saidOn = (project: ResolvedProject) => (speaker: string) => project.tracks.flatMap((t, k) => (trackMeta(project, t, k)?.name === speaker ? t.formattedWords : []));
const isSliver = (r: IdRow): boolean => r.rule === "tau-suspect-sliver" && !r.pause;
const openRow = (r: IdRow): boolean => !r.ignored && !r.resolved;

/** One step as it will be made: what it changes, and what to say of it. */
interface Planned { op: OpLabel; edits: Edit[]; left: (string | undefined)[] }
interface Step { name: string; note: string; plan: (now: Look) => Promise<{ made?: Planned; said: string[] }> }

/** What stands out in the composition, for the top of the report. */
function standing(look: Look): string[] {
  const words = spokenOf(look.words), cast = castOf(words), baseline = readBaseline(), open = look.rows.filter(openRow);
  const minutes = (look.words.at(-1)?.end ?? 0) / 60, long = open.filter((r) => r.rule === "tau-silence").map((r) => (r.compTimeEnd ?? 0) - (r.compTime ?? 0));
  const slivers = open.filter(isSliver), fix = open.filter((r) => r.tier === "fix"), by = new Map<string, number>();
  for (const r of fix) by.set(r.rule, (by.get(r.rule) ?? 0) + 1);
  return [
    ...rateLines(ratesOf(words), (s) => usualFor(baseline, s, cast)),
    `pauses of 0.8 s or more: ${long.length}, ${(long.length / Math.max(minutes, 1)).toFixed(1)} a minute; ${long.filter((s) => s > TOO_LONG).length} over ${TOO_LONG} s, ${long.filter((s) => s > 2).length} over 2 s`,
    `slivers: ${slivers.length}`,
    `fix rows: ${fix.length}${fix.length ? ` (${[...by].map(([rule, n]) => `${rule.replace(/^tau-/, "")} ${n}`).join(", ")})` : ""}`,
  ];
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("tidy", { values: ["comp", "sequence"], reads: ["mute"], writes: ["judge"], booleans: ["apply", "no-sync", ...GATE_FLAGS] });
  const apply = "apply" in options, [input] = positional;
  if (!input) throw new Error("Usage: descript tidy <project | episode> --comp <name> [--judge <file.md>] [--mute <ids.json>] [--apply]");
  const asked = options.mute ? new Set(idsIn(options.mute, "--mute")) : undefined;
  const episode = openEpisodeIfNamed(input);
  const { jwt, projectId } = await resolveProjectId(episode?.projectId ?? input);
  const dataToml = episode?.dataToml ?? dataTomlOfProject(projectId);
  const { store, project: whole, projectInfo, target: { comp, scope } } = await openLive(jwt, projectId, {
    apply, share: true,
    resolve: (p, { name }) => {
      const chosen = cname(compositionOrExit(p.compositions, options.comp, name));
      return { comp: chosen, scope: resolveSequenceScope(p, { sequence: options.sequence, composition: chosen }) };
    },
  });
  const within = (p: ResolvedProject) => scopedProject(p, scope), stored = within(whole);
  const ignores = readIgnores(projectId), hear = { projectId, ignores, fetcher: (g: string) => downloadMediaAudio(jwt, projectId, g) };
  const again = (flags: Record<string, string>, preview = true) => commandLine("tidy", input, { flags: { comp, ...flags }, preview });

  // Every mute rebuilds the sequence's text. Text written under an older rule would change everywhere with it, and no undo
  // could give it back: that rebuild is a step of its own, made first. A dry run goes on as if it had been.
  const older = computeAdoptRollupEdits(stored, options.sequence ? { sequenceName: options.sequence } : {}), rebuilt = older.stats.words.places > 0 || older.stats.separators > 0;
  const rebuild = commandLine("edit", "adopt-rollup", { more: [projectId], ...(options.sequence ? { flags: { sequence: options.sequence } } : {}) });
  if (rebuilt && apply) throw new Refused(`the sequence's text was written under an older rule, and a mute could not be undone: first ${rebuild}`);
  const first = rebuilt ? applyEdits(stored, older.edits, { share: true }) : stored;
  const began = await lookAt(first, comp, hear);
  console.log(`\n"${projectInfo.name}", ${comp}, as it is now`);
  for (const l of standing(began)) console.log(`  ${l}`);
  const inStep = dataToml ? await compositionsInStep(dataToml, stored.doc) : [];
  console.log(`  draft: ${dataToml ? (inStep.includes(comp) ? "in step" : `not known to be in step (${commandLine("check", dataToml)})`) : "no episode names this project"}`);
  if (rebuilt) console.log(`  ⚠ first: the sequence's text was written under an older rule. ${rebuild} rebuilds it; what follows is as if it had`);
  const labels = labelNotes(first, labelsDirFor(projectId));
  if (labels.length) console.log(filledIn(`  ⚠ labels: ${labels.join(", ")}. ${RELABEL_HINT}`));
  if (began.notRun.length) console.log(`  not looked at: ${began.notRun.join(", ")}`);
  if (began.notRun.includes("tau-filler")) throw new Error(filledIn(`the fillers could not be looked at. ${RELABEL_HINT}`));

  const { auto, judge, unsafe } = mutesOf(began.words, began.rows.filter(openRow)), byId = new Map(began.rows.map((r) => [r.id, r]));
  const rowsOf = (ids: readonly string[]) => ids.flatMap((id) => byId.get(id) ?? []);
  const free = new Set([...auto, ...judge].map((m) => m.id)), why = new Map(unsafe.map((m) => [m.id, m.why]));
  const refusedIds = [...(asked ?? [])].filter((id) => !free.has(id)), left = refusedIds.map((id) => `${id}: ${why.get(id) ?? "no open like or right of this composition has that id"}`);
  if (options.judge) {
    const rates = rateLines(ratesOf(spokenOf(began.words)), (s) => usualFor(readBaseline(), s, castOf(spokenOf(began.words))));
    fs.writeFileSync(options.judge, judgePage({
      title: `${projectInfo.name}, ${comp}: which likes and rights to mute`, rubric: fs.readFileSync(RUBRIC, "utf8"), rates, judge,
      back: `Write the ids to mute as a JSON list (\`["1a2b3", …]\`) to a file, then: \`${again({ mute: "<ids.json>" })}\`. The word in question is in [brackets].`,
    }));
  }

  // where the mutes made so far play; a mute moves nothing, so these times hold until the trims
  const muted: Stretch[] = [];
  const mute = (name: string, note: string, ids: string[], list: boolean): Step => ({ name, note, plan: async (now) => {
    const { go: may, not } = planMutes(rowsOf(ids), saidOn(now.project));
    const made = may.length ? planned({ kind: "silence-fillers", spans: may.map((g) => g.span) }, now) : undefined;
    const go = made ? may.filter((_, i) => made.left[i] === undefined) : [];
    const kept = [...not, ...may.flatMap(({ row }, i) => (made && made.left[i] === undefined ? [] : [{ row, why: made?.left[i] ?? "it is silent already" }]))];
    const said = kept.map((n) => `  left ${n.row.id} “${n.row.text ?? ""}”: ${n.why}`);
    if (!made) return { said };
    muted.push(...go.map(({ row }) => ({ from: row.compTime ?? 0, to: row.compTimeEnd ?? row.compTime ?? 0 })));
    const joined = judge.filter((m) => m.joined && go.some((g) => g.row.id === m.id));
    return { made, said: [`  ${go.length} muted`, ...(list && joined.length ? [`  listen to these ${joined.length}, joined to the word before: ${joined.map((m) => m.time).join(", ")}`] : []), ...said] };
  } });
  const planned = (request: WriteRequest, now: Look): Planned | undefined => {
    try {
      const p = planWrite(request, { projectId, project: now.project, comp, log: () => [], ignores: () => ignores, labelsFor: () => null });
      return "snapshot" in p || !p.did ? undefined : { op: p.op, edits: p.edits, left: p.stats.fillers?.map((f) => f.left) ?? [] };
    } catch (e) {
      if (e instanceof NotPlanned) return undefined;
      throw e;
    }
  };
  const steps: Step[] = [
    mute("um and uh", "", auto.map((m) => m.id), false),
    mute("like and right", asked ? "" : `${judge.length} to judge: nothing is muted without --mute`, [...(asked ?? [])].filter((id) => free.has(id)), true),
    { name: "pauses the mutes leave", note: "", plan: async (now) => {
      const dismissed = ignoredIn(now.project, "tau-silence", ignores);
      let plan = planTrims(now.project, comp, now.mix, muted, dismissed);
      const all = plan.items.length;
      if (plan.edits.length) {
        // a trim that makes a new Problems row beside it is one for an ear
        const after = await lookAt(applyEdits(now.project, plan.edits, { share: true }), comp, hear), worse = madeRows(now, after).map((r) => beforeTrims(r.compTime ?? -1, plan.items));
        if (worse.length) plan = planTrims(now.project, comp, now.mix, muted, (it) => dismissed(it) || worse.some((t) => t > it.region.start - 0.5 && t < it.region.end + 0.5));
      }
      const said = plan.items.map((it) => `  ${formatTimeTenths(it.region.start)}  ${it.region.duration.toFixed(1)} s → ${it.keep.toFixed(1)} s`);
      if (all > plan.items.length) said.push(`  ${all - plan.items.length} more left as they are: shortened, they would make a new problem`);
      return { said, ...(plan.edits.length ? { made: { op: "trim-silence" as const, edits: plan.edits, left: [] } } : {}) };
    } },
  ];

  // the levels are read again after each step: their lines were said the first time
  const quietly = async <T>(act: () => Promise<T>): Promise<T> => {
    const { log } = console;
    console.log = () => undefined;
    try { return await act(); } finally { console.log = log; }
  };
  let now = began, saves = 0, refused = false;
  for (const [i, step] of steps.entries()) {
    const { made, said } = await quietly(() => step.plan(now));
    console.log(`\n${i + 1}. ${step.name}: ${step.note || (made ? "" : "nothing to do")}`.trimEnd());
    for (const l of said) console.log(l);
    if (!made?.edits.length) continue;
    const at = new Date().toISOString(), after = await quietly(() => lookAt(applyEdits(now.project, made.edits, { share: true }), comp, hear));
    // A row for each filler, and none for another finding that a mute cleared too: two rows of one silence are one undo. The trims
    // are one row: a shorter pause moves which silences elsewhere count as long, and what cleared those is not theirs to undo.
    const fillers = (l: Look) => l.issues.filter((x) => x.rule === "tau-filler");
    const rows: ActionEntry[] = stampRun(rowsForWrite({ op: made.op, at, comp, pre: now.project, edits: made.edits, after: after.project }, made.op === "silence-fillers" ? { before: fillers(now), after: fillers(after) } : undefined), now.project);
    const half = notWhollyUndone(after.project, rows), stops = half ? [`its undo would not give everything back: ${half}`] : saves === 0 && apply ? store.gate(projectId, after.project) : [];
    if (stops.length) {
      refused = true;
      for (const s of stops) console.log(`  ✗ ${s}`);
      if (apply) break;
      continue;
    }
    if (!apply) { now = after; continue; }
    await store.save(projectId, after.project, { note: { ops: [made.op === "trim-silence" ? "silence" : made.op] } });
    addResolved(projectId, rows);
    saves++;
    console.log(`  saved. Undo: ${commandLine("revert", input, { flags: { run: rows[0].runStamp?.id ?? "" } })}`);
    now = await lookAt(within((await store.load(projectId, { share: true })).project), comp, hear);
  }
  if (!apply) {
    const gate = store.gate(projectId, now.project);
    refused ||= gate.length > 0;
    for (const g of gate) console.log(`  ✗ the save would be refused: ${g}`);
  }
  store.discard(projectId);

  console.log(`\n${apply ? "As it is now" : "As it would be"}`);
  for (const l of standing(now)) console.log(`  ${l}`);
  const made = madeRows(began, now);
  console.log(`  new Problems rows: ${made.length}${made.length ? "" : ", so no join got worse"}`);
  for (const r of made) console.log(`    ${r.id}  ${formatTimeTenths(r.compTime ?? 0)}  ${saidOf(r)}${r.rule === "tau-tight-seam" || r.rule === "tau-run-on" ? `; add space there: edit-comp {"op":"pause","at":"${formatTimeTenths(r.compTime ?? 0)}","seconds":0.35}` : ""}`);
  const slivers = now.rows.filter((r) => openRow(r) && isSliver(r));
  for (const r of slivers) console.log(`  sliver ${r.id}  ${formatTimeTenths(r.compTime ?? 0)}: ${r.sliverAction ?? "listen"}${r.sliverWhy ? ` (${r.sliverWhy})` : ""}`);
  if (slivers.some((r) => r.sliverAction === "absorb" || r.sliverAction === "delete")) console.log(`  ${commandLine("edit", "resolve-slivers", { more: [projectId], flags: { composition: comp }, preview: true })} does those it can`);
  if (left.length) console.log(`\nLeft out of --mute:\n${left.map((l) => `  ${l}`).join("\n")}`);
  console.log(`\n${unsafe.length} filler(s) only an ear can judge, not offered: ${counted(unsafe.map((m) => (m.why.startsWith("its label") ? "its label is in doubt" : m.why)))}`);

  if (saves && dataToml && !("no-sync" in options)) followEpisode(dataToml, inStep);
  console.log(`\nNext: ${options.judge ? `read ${options.judge}, write the ids to mute to a file, then ${again({ mute: "<ids.json>" })}` : apply ? commandLine("check", dataToml ?? "<episode>") : asked ? `${again({ mute: options.mute ?? "" }, false)} saves each step` : judge.length ? again({ judge: "<file.md>" }) : `${again({}, false)} saves each step`}`);
  const code: Exit = refused ? (saves ? EXIT.partial : EXIT.refused) : left.length ? EXIT.partial : EXIT.done;
  process.exit(code);
}

/** The rows that were not there before, but for what a mute is expected to leave: a pause, another filler beside it. */
const madeRows = (before: Look, after: Look): IdRow[] =>
  delta(before.rows, after.rows, knownRow).made.filter((r) => openRow(r) && r.tier !== "info" && r.rule !== "tau-filler" && r.rule !== "tau-silence");
const counted = (list: readonly string[]): string => {
  const n = new Map<string, number>();
  for (const x of list) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([x, k]) => `${k} ${x}`).join("; ") || "none";
};

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
