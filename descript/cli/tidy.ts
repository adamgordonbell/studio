#!/usr/bin/env tsx
/**
 * tidy.ts — the clean-up pass over an edited talk, as one edit: the ums and uhs, the likes and rights somebody has judged, the
 * long pauses, and the cuts where two thoughts run together.
 *
 *   descript tidy <project | episode> --comp <name> --judge <page.md>            # where it stands, and the page to judge from
 *   descript tidy <project | episode> --comp <name> --marks <marks.json>         # DRY RUN: what it would do
 *   descript tidy <project | episode> --comp <name> --marks <marks.json> --apply # one edit, one line in History, one undo
 *     [--mute <ids.json>]   only the likes and rights to mute, as a list of ids
 *     [--sequence <name>]   where two sequences play the same recordings
 *     [--no-sync]           with --apply: leave the episode's files for `descript sync`
 *
 * The page is for a judge who has read the whole cut (it is written beside the page): a person, or the model that runs this
 * command. Nothing here calls one. Its rubrics are docs/filler-rubric.md and docs/pause-rubric.md. The marks are
 *
 *   {"page": "page.md", "mute": [ids], "keep": [ids], "space": [ids], "close": [ids, or {"id", "why"}]}
 *
 * `mute`: the likes and rights to silence. `keep`: the pauses to leave; every other pause on the page is shortened to about
 * 0.5 s, as the editor's Trim does it. `space`: the run-together cuts that need room. `close`: decisions that could have gone the
 * other way. A part that is not there was not judged, and nothing is done about it. What was judged and left alone is saved as an
 * Ignore with --apply, so the next page does not ask it again.
 *
 * What it does, in order (docs/tidy.md says why): um and uh with quiet before them, muted, no reading; the likes and rights;
 * the room; the pauses. A pause that these mutes left and nobody judged is shortened when it is over 1.3 s. It is all planned
 * first, linted, and undone in memory; a trim that would make a new Problems row is left out, and an edit that would not be
 * given back whole is not made. Slivers are listed, not touched.
 *
 * --apply ends with a short list of the close calls, each with its time, its words and what was done: those named in `close`, and
 * those that went against what the page said of them.
 *
 * With the project open in the editor it reads and writes through that, unsaved edits and all; else it goes to Descript itself.
 *
 * Exit codes: 0 done, or nothing to do; 1 refused (a dry run: the save would be); 2 the command could not be read, or
 * failed; 3 some of the ids were left out; 4 the return gate.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AudioFetcher, EnergyMap } from "../lib/audio/audio-energy.js";
import { heardPauses } from "../lib/audio/heard-pauses.js";
import { buildWordTimingMap } from "../lib/audio/silence-plan.js";
import { applyCompEditPlan, asWritten, planCompEdits, type CompEditSpec } from "../lib/comp-edits.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { musicLevels } from "../lib/audio/music-levels.js";
import { musicSounds } from "../lib/audio/music-sounds.js";
import { resolveProjectEnergy, resolveTrackEnergyAsync, trackMeta, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { commandLine } from "../lib/command-line.js";
import { downloadMediaAudio, getDescriptJWT } from "../lib/descript-api.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import { readBaseline, usualFor } from "../lib/filler-baseline.js";
import { castOf, ratesOf, spokenOf } from "../lib/filler-density.js";
import { mutesOf } from "../lib/filler-mutes.js";
import { stampFindings } from "../lib/fst/finding-stamp.js";
import { addIgnore, ignoredIn, readIgnores, type IgnoreEntry } from "../lib/fst/ignores.js";
import { lintRows } from "../lib/fst/panel-rows.js";
import type { IgnoreBody } from "../lib/fst/routes.js";
import { ignoreBody } from "../lib/fst/row-command.js";
import { CLI } from "../lib/fst/row-policy.js";
import { ignoredRow } from "../lib/fst/row-span.js";
import { silenceTilesByRef } from "../lib/label-lift.js";
import { labelNotes, labelsDirFor, labelsToDecide, readTrackLabelsByName } from "../lib/labels.js";
import { liveRules, runLint } from "../lib/lint/index.js";
import type { Issue } from "../lib/lint/types.js";
import { paceLines, paceOf } from "../lib/pace.js";
import { cname, requireComposition } from "../lib/pick-comp.js";
import { heardIn, type HeardWord } from "../lib/plays.js";
import { saidOf, severalRows, withIds, type IdRow } from "../lib/problem-loop.js";
import { RELABEL_HINT } from "../lib/relabel-hint.js";
import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { computeAdoptRollupEdits } from "../lib/sequence-breaks.js";
import { Refused } from "../lib/refused.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { afterTrims, beforeTrims, madeOrWorse, meet, muteEdit, openRow, pausesOf, planMutes, rateLines, ROOM, roomEdit, shortenEdit, toShorten, type Stretch } from "../lib/tidy.js";
import { closeCalls, headingsOf, idsOnPage, judgePage, pausesToJudge, readMarks, spacesToJudge, type Judged, type Marks, type PauseItem } from "../lib/tidy-page.js";
import type { ResolvedProject } from "../lib/types.js";
import { formatTimeTenths } from "../lib/utils.js";
import { acting } from "./acting.js";
import { editorHolding } from "./editor-or-direct.js";
import { EXIT, runMain, type Exit } from "./exit.js";
import { commandFlags, filledIn, GATE_FLAGS, nowAbout } from "./flags.js";
import { compClips, editState, onOpenProject, post } from "./fst-client.js";
import { make } from "./fst-ops.js";
import { idsIn } from "./ids-file.js";
import { narrowTo } from "./lint-project.js";
import { notWhollyUndone, rowsOfParts, saveLiveEdit, type HistoryPart } from "./live-edit.js";
import { dataTomlOfProject, openEpisodeIfNamed } from "./open-episode.js";
import { openLive } from "./open-live.js";
import { rowId } from "./problem-rows.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";

const DOCS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../docs");

/** A composition as it is heard, and what the lint says of it. */
export interface Look { project: ResolvedProject; mix: EnergyMap; tracks: TrackEnergy[]; issues: Issue[]; notRun: string[]; words: HeardWord[]; rows: IdRow[] }

export async function lookAt(project: ResolvedProject, comp: string, o: { projectId: string; fetcher: AudioFetcher; ignores: IgnoreEntry[] }): Promise<Look> {
  const rc = requireComposition(project.compositions, comp), { doc } = project;
  const refs = new Set(rc.taus.flatMap((t) => (t.audioSegment?.mediaRefId ? [t.audioSegment.mediaRefId] : [])));
  const mix = await resolveProjectEnergy(project, refs, o), tracks = await resolveTrackEnergyAsync(project, o), music = await musicSounds(project, o.fetcher), levels = await musicLevels(project, o.fetcher);
  const { issuesByRule, notRun } = runLint(narrowTo(doc, rc.composition.id), liveRules, { whole: doc, mix, tracks, music, levels, projectId: o.projectId, scope: project.scope });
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

/** What stands out in the composition, before and after. */
function standing(look: Look, comp: string): string[] {
  const words = spokenOf(look.words), cast = castOf(words), baseline = readBaseline(), open = look.rows.filter(openRow);
  const { taus } = requireComposition(look.project.compositions, comp), pauses = heardPauses(taus, look.mix, buildWordTimingMap(look.project));
  const slivers = open.filter(isSliver), fix = open.filter((r) => r.tier === "fix"), by = new Map<string, number>();
  for (const r of fix) by.set(r.rule, (by.get(r.rule) ?? 0) + 1);
  return [
    ...rateLines(ratesOf(words), (s) => usualFor(baseline, s, cast)),
    ...paceLines(paceOf(pauses, heardIn(look.project, comp))),
    `two thoughts run together: ${open.filter((r) => r.rule === "tau-run-on").length}`,
    `slivers: ${slivers.length}`,
    `fix rows: ${fix.length}${fix.length ? ` (${[...by].map(([rule, n]) => `${rule.replace(/^tau-/, "")} ${n}`).join(", ")})` : ""}`,
  ];
}

/** Where the project is read from, and what saves it. */
interface Source { project: ResolvedProject; name: string; comp: string; fetcher: AudioFetcher; projectId: string; dataToml?: string; save: (list: CompEditSpec[], made: Made) => Promise<void>; check: (made: Made) => string[]; ignore: (e: IgnoreBody) => Promise<unknown>; end: () => void }
interface Made { project: ResolvedProject; history: HistoryPart[] }

/** The marks given, with the page they were judged from. */
function marksOf(options: { marks?: string; mute?: string }): Marks | undefined {
  if (!options.marks && !options.mute) return undefined;
  const marks: Marks = options.marks ? readMarks(JSON.parse(fs.readFileSync(options.marks, "utf8")), `--marks ${options.marks}`) : { close: new Map() };
  if (options.mute) marks.mute = [...new Set([...(marks.mute ?? []), ...idsIn(options.mute, "--mute")])];
  if (marks.page !== undefined) marks.read = idsOnPage(fs.readFileSync(path.resolve(options.marks ? path.dirname(options.marks) : "", marks.page), "utf8"));
  return marks;
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("tidy", { values: ["comp", "sequence"], reads: ["mute", "marks"], writes: ["judge"], booleans: ["apply", "no-sync", ...GATE_FLAGS] });
  const apply = "apply" in options, [input] = positional;
  if (!input) throw new Error("Usage: descript tidy <project | episode> --comp <name> [--judge <page.md>] [--marks <marks.json>] [--apply]");
  const marks = marksOf(options);
  const from = await source(input, options, apply), { project: stored, comp, projectId, dataToml } = from;
  const ignores = readIgnores(projectId), hear = { projectId, ignores, fetcher: from.fetcher };
  const look = (p: ResolvedProject) => lookAt(p, comp, hear);
  const again = (flags: Record<string, string>, preview = true) => commandLine("tidy", input, { flags: { comp, ...flags }, preview });

  // Every mute rebuilds the sequence's text. Text written under an older rule would change everywhere with it, and no undo
  // could give it back: that rebuild is a step of its own, made first. A dry run goes on as if it had been.
  const older = computeAdoptRollupEdits(stored, options.sequence ? { sequenceName: options.sequence } : {}), rebuilt = older.stats.words.places > 0 || older.stats.separators > 0;
  const rebuild = commandLine("edit", "adopt-rollup", { more: [projectId], ...(options.sequence ? { flags: { sequence: options.sequence } } : {}) });
  if (rebuilt && apply) throw new Refused(`the sequence's text was written under an older rule, and a mute could not be undone: first ${rebuild}`);
  const first = rebuilt ? applyEdits(stored, older.edits, { share: true }) : stored;
  const began = await look(first);
  console.log(`\n"${from.name}", ${comp}, as it is now`);
  for (const l of standing(began, comp)) console.log(`  ${l}`);
  const inStep = dataToml ? await compositionsInStep(dataToml, stored.doc) : [];
  console.log(`  draft: ${dataToml ? (inStep.includes(comp) ? "in step" : `not known to be in step (${commandLine("check", dataToml)})`) : "no episode names this project"}`);
  if (rebuilt) console.log(`  ⚠ first: the sequence's text was written under an older rule. ${rebuild} rebuilds it; what follows is as if it had`);
  const labels = labelNotes(first, labelsDirFor(projectId));
  if (labels.length) console.log(filledIn(`  ⚠ labels: ${labels.join(", ")}. ${RELABEL_HINT}`));
  if (began.notRun.length) console.log(`  not looked at: ${began.notRun.join(", ")}`);
  if (began.notRun.includes("tau-filler")) throw new Error(filledIn(`the fillers could not be looked at. ${RELABEL_HINT}`));

  // the ums and uhs, which nobody has to judge: what is asked is asked of the cut with them gone
  const list: CompEditSpec[] = [], muted: Stretch[] = [];
  const doing = (p: ResolvedProject, spec: CompEditSpec) => quietly(() => look(applyCompEditPlan(p, planCompEdits(p, comp, [spec]), { share: true }).project));
  /** What is heard with one more edit of the list made. */
  const withMade = (from: Look, spec: CompEditSpec | undefined) => { if (spec) list.push(spec); return spec ? doing(from.project, spec) : from; };
  const mute = (now: Look, rows: readonly IdRow[]) => {
    const { go, not } = planMutes(rows, saidOn(now.project)), m = muteEdit(now.project, go);
    muted.push(...m.done.map((r) => ({ from: r.compTime ?? 0, to: r.compTimeEnd ?? r.compTime ?? 0 })));
    return { spec: m.spec, done: m.done, not: [...not, ...m.not] };
  };
  const { auto, unsafe } = mutesOf(began.words, began.rows.filter(openRow)), autoIds = new Set(auto.map((m) => m.id));
  const ums = mute(began, began.rows.filter((r) => autoIds.has(r.id)));
  const asked = await withMade(began, ums.spec);

  const open = asked.rows.filter(openRow), heard = heardIn(asked.project, comp);
  const judged: Judged = { mute: mutesOf(asked.words, open).judge, pauses: pausesToJudge(open, heard, headingsOf(asked.project, comp)), spaces: spacesToJudge(open, heard) };
  if (options.judge) {
    const whole = options.judge.replace(/(\.md)?$/, ".cut.md");
    fs.writeFileSync(whole, pullComp(asked.project, comp).timed);
    fs.writeFileSync(options.judge, judgePage({
      ...judged, title: `${from.name}, ${comp}: what to mute, which pauses to keep, which cuts need room`, whole, file: options.judge,
      fillerRubric: fs.readFileSync(path.join(DOCS, "filler-rubric.md"), "utf8"), pauseRubric: fs.readFileSync(path.join(DOCS, "pause-rubric.md"), "utf8"),
      standing: standing(asked, comp), back: `Then \`${again({ marks: "<marks.json>" })}\` says what that comes to, and \`${again({ marks: "<marks.json>" }, false)}\` does it.`,
    }));
    console.log(`\n${options.judge}: ${judged.mute.length} likes and rights, ${judged.pauses.length} long pauses, ${judged.spaces.length} cuts where two thoughts run together. The whole cut, to be read first: ${whole}`);
  }

  // ids that mean nothing here. A pause to keep that is not found would be shortened: the page is of another state of the cut
  const every = new Map(asked.rows.map((r) => [r.id, r])), offered = { mute: ids(judged.mute), keep: ids(judged.pauses), space: ids(judged.spaces) }, why = new Map(unsafe.map((m) => [m.id, m.why]));
  const lost = (marks?.keep ?? []).filter((id) => !offered.keep.has(id) && !every.get(id)?.ignored);
  if (lost.length) throw new Refused(`no pause of this composition has the id ${lost.join(", ")}: it was changed since the page was written (by these marks, if they were applied), and those would be shortened. Write the page again (--judge)`);
  const notHere = (part: "mute" | "space", what: string) => (marks?.[part] ?? []).filter((id) => !offered[part].has(id)).map((id) => `${id}: ${why.get(id) ?? (every.get(id)?.ignored ? "it is ignored" : `no open ${what} of this composition has that id`)}`);
  const left = [...notHere("mute", "like or right"), ...notHere("space", "run-together cut")];
  /** Was it asked on the page that was judged? One that has come since was not. */
  const wasRead = (id: string) => marks?.read?.has(id) ?? true;

  const likes = mute(asked, asked.rows.filter((r) => offered.mute.has(r.id) && marks?.mute?.includes(r.id)));
  const now = await withMade(asked, likes.spec);
  const spaced = judged.spaces.filter((s) => marks?.space?.includes(s.id)), kept = new Set(marks?.keep);
  const pauses = pausesOf(now.project, comp, now.mix, ignoredIn(now.project, "tau-silence", ignores));
  const onPage = marks?.keep && judged.pauses.map((p) => ({ from: p.at, to: p.to, keep: kept.has(p.id) || !wasRead(p.id) }));
  let trims = toShorten(pauses, muted, onPage), held = 0;
  const shorten = shortenEdit(now.project, comp, now.mix, trims);
  if (shorten) {
    // a trim that makes a new Problems row beside it is one for an ear
    const after = await doing(now.project, shorten);
    const worse = madeOrWorse(now.rows, after.rows).map((r) => beforeTrims(r.compTime ?? -1, trims)), all = trims.length;
    trims = trims.filter((it) => !worse.some((t) => t > it.region.start - 0.5 && t < it.region.end + 0.5));
    held = all - trims.length;
  }
  const last = shortenEdit(now.project, comp, now.mix, trims);
  list.push(...spaced.map(roomEdit), ...(last ? [last] : []));

  const energy = spaced.length ? now.tracks : [], plan = planCompEdits(first, comp, list, { energy }), result = applyCompEditPlan(first, plan, { share: true });
  const made: Made = { project: result.project, history: result.applied.map(({ pre, edits, step }) => ({ op: `edit-comp ${step.spec.op}`, comp, pre, edits, ...(step.rowsAs ? { rowsAs: step.rowsAs } : {}) })) };

  console.log(`\n1. um and uh: ${ums.done.length} muted`);
  for (const n of ums.not) console.log(`  left ${n.row.id} “${n.row.text ?? ""}”: ${n.why}`);
  console.log(`\n2. like and right: ${marks?.mute ? `${likes.done.length} of ${judged.mute.length} muted` : `${judged.mute.length} to judge`}`);
  const joined = judged.mute.filter((m) => m.joined && likes.done.some((r) => r.id === m.id));
  if (joined.length) console.log(`  joined to the word before, so listen for a cut-off: ${joined.map((m) => m.time).join(", ")}`);
  for (const n of likes.not) console.log(`  left ${n.row.id} “${n.row.text ?? ""}”: ${n.why}`);
  console.log(`\n3. two thoughts run together: ${marks?.space ? `${spaced.length} of ${judged.spaces.length} given room` : `${judged.spaces.length} to judge`}`);
  for (const step of plan.steps.filter((s) => s.spec.op === "trim" || s.spec.op === "pause")) for (const l of step.describe.split("\n")) console.log(`  ${l}`);
  const stays = judged.pauses.filter((p) => kept.has(p.id));
  console.log(`\n4. long pauses: ${marks?.keep ? `${stays.length} kept, ` : `${judged.pauses.length} to judge; `}${trims.length} shortened, ${trims.reduce((s, t) => s + t.saved, 0).toFixed(1)} s in all`);
  if (marks?.keep && !marks.read) console.log("  the marks name no page, so every pause listed now is taken to have been judged");
  const unread = marks?.keep ? judged.pauses.filter((p) => !wasRead(p.id)).length : 0;
  if (unread) console.log(`  ${unread} not on the page that was judged: left as they are`);
  if (!apply) for (const it of trims) console.log(`  ${formatTimeTenths(it.region.start)}  ${it.region.duration.toFixed(1)} s → ${it.keep.toFixed(1)} s`);
  if (held) console.log(`  ${held} more left as they are: shortened, they would make a new problem`);

  const after = list.length ? await quietly(() => look(result.project)) : began, worse = madeOrWorse(began.rows, after.rows);
  const refusals: string[] = [];
  if (list.length) {
    const half = await quietly(() => Promise.resolve(notWhollyUndone(result.project, rowsOfParts(made.history).rows)));
    if (half) refusals.push(`its undo would not give everything back: ${half}`);
    refusals.push(...from.check(made));
  }
  for (const r of refusals) console.log(`  ✗ ${apply ? "not saved" : "the save would be refused"}: ${r}`);

  console.log(`\nWith all of it done`);
  for (const l of standing(after, comp)) console.log(`  ${l}`);
  console.log(`  Problems rows new, or worse than they were: ${worse.length}${worse.length ? "" : ", so no join got worse"}`);
  for (const r of worse) console.log(`    ${r.id}  ${formatTimeTenths(r.compTime ?? 0)}  ${saidOf(r)}`);
  const slivers = after.rows.filter((r) => openRow(r) && isSliver(r));
  for (const r of slivers) console.log(`  sliver ${r.id}  ${formatTimeTenths(r.compTime ?? 0)}: ${r.sliverAction ?? "listen"}${r.sliverWhy ? ` (${r.sliverWhy})` : ""}`);
  if (slivers.some((r) => r.sliverAction === "absorb" || r.sliverAction === "delete")) console.log(`  ${commandLine("edit", "resolve-slivers", { more: [projectId], flags: { composition: comp }, preview: true })} does those it can`);
  if (left.length) console.log(`\nLeft out of the marks:\n${left.map((l) => `  ${l}`).join("\n")}`);
  console.log(`\n${unsafe.length} filler(s) only an ear can judge, not offered: ${counted(unsafe.map((m) => (m.why.startsWith("its label") ? "its label is in doubt" : m.why)))}`);

  const shortened = new Set(judged.pauses.filter((p) => trims.some((it) => meet({ from: p.at, to: p.to }, { from: it.region.start, to: it.region.end }))).map((p) => p.id));
  const mutedIds = new Set(likes.done.map((r) => r.id)), spacedIds = ids(spaced);
  if (apply && !refusals.length) {
    if (list.length) await from.save(list, made);
    // judged, and left as they are; a pause a mute made longer, as it is now
    const grown = (p: PauseItem) => now.rows.find((r) => r.rule === "tau-silence" && meet({ from: p.at, to: p.to }, { from: r.compTime ?? 0, to: r.compTimeEnd ?? r.compTime ?? 0 })) ?? p.row;
    const answered = [
      ...(marks?.mute ? judged.mute.filter((m) => !marks.mute?.includes(m.id) && wasRead(m.id)).flatMap((m) => every.get(m.id) ?? []) : []),
      ...stays.map(grown),
      ...(marks?.space ? judged.spaces.filter((s) => !spacedIds.has(s.id) && wasRead(s.id)).map((s) => s.row) : []),
    ];
    const bodies = answered.flatMap((r) => { const b = ignoreBody(r, CLI); return "rule" in b ? [b] : []; });
    for (const b of bodies) await from.ignore(b);
    if (bodies.length) console.log(`\n${bodies.length} judged and left as they are, so ignored: the next page does not ask them again`);
    if (list.length && dataToml && !("no-sync" in options)) followEpisode(dataToml, inStep);
  }
  from.end();
  if (marks && !refusals.length) {
    const close = closeCalls(judged, { muted: mutedIds, shortened, spaced: spacedIds }, marks);
    console.log(`\nClose calls${apply ? ", to check by ear" : ""}: ${close.length || "none"}${apply && close.length ? " (each time on the page → as it is now)" : ""}`);
    const nowAt = (at: number) => afterTrims(at, trims) + spaced.reduce((n, x) => n + (x.at < at ? x.row.moveEdge?.by ?? ROOM : 0), 0);
    for (const c of close) console.log(`  ${formatTimeTenths(c.at)} → ${formatTimeTenths(nowAt(c.at))}  ${c.done}: ${c.words}\n      ${c.why}`);
    if (apply && list.length) console.log(`The undo line above takes the whole pass back; one row of it is undone in the editor's History.`);
  }
  const next = options.judge ? `read the cut and ${options.judge}, write the marks, then ${again({ marks: "<marks.json>" })}` : apply ? commandLine("check", dataToml ?? "<episode>") : marks ? `${again(options.marks ? { marks: options.marks, ...(options.mute ? { mute: options.mute } : {}) } : { mute: options.mute ?? "" }, false)} does it` : again({ judge: "<page.md>" });
  console.log(`\nNext: ${next}`);
  const code: Exit = refusals.length ? EXIT.refused : left.length ? EXIT.partial : EXIT.done;
  process.exit(process.exitCode ? Number(process.exitCode) : code);
}

const ids = (list: readonly { id: string }[]): Set<string> => new Set(list.map((x) => x.id));
/** The levels are read again for each look: their lines were said the first time. */
async function quietly<T>(act: () => Promise<T>): Promise<T> {
  const { log } = console;
  console.log = () => undefined;
  try { return await act(); } finally { console.log = log; }
}

/** The project as the editor holds it, or as Descript does; and the way back to the same place. */
async function source(input: string, options: { comp?: string; sequence?: string }, apply: boolean): Promise<Source> {
  const episode = openEpisodeIfNamed(input), ref = episode?.projectId ?? input;
  /** an editor that is there and ill, busy or read-only ends an --apply; a dry run reads Descript's own copy, and says so */
  const holding = (id: string) => editorHolding(id).catch((e: unknown) => {
    if (apply) throw e;
    console.log(`the editor is not asked: ${(e as Error).message}`);
    return null;
  });
  let open = await holding(ref), known: Awaited<ReturnType<typeof resolveProjectId>> | undefined;
  if (!open) open = await holding((known = await resolveProjectId(ref)).projectId); // named by its name, it is only known now
  const projectId = open?.projectId ?? known?.projectId ?? ref, jwt = known?.jwt ?? "";
  // with the editor's copy, Descript is asked for a recording only, and only one that was never heard here
  const fetcher = (g: string) => downloadMediaAudio(jwt || getDescriptJWT(), projectId, g), dataToml = episode?.dataToml ?? dataTomlOfProject(projectId) ?? undefined;
  if (open) {
    onOpenProject("tidy", open);
    nowAbout({ project: open.projectId });
    const comp = compositionOrExit((open.compositions ?? []).map((name) => ({ name })), options.comp, open.project).name ?? "";
    const { saved } = await editState(), { project } = await compClips(comp);
    console.log(`\nProject "${open.project ?? projectId}" is open in the editor: it is read there, unsaved edits and all${apply ? ", and the edit goes through it" : ""}.`);
    return {
      project, name: open.project ?? projectId, comp, fetcher, projectId, dataToml, check: () => [], end: () => undefined,
      save: (edits) => acting(comp, { "if-head": saved }, async () => { await make("edit-comp", { comp, edits: edits.map(asWritten) }, "tidy"); return { way: "editor" }; }),
      ignore: (body) => post("/ignore", { ...body, comp }),
    };
  }
  const { store, project: whole, projectInfo, target: { comp, scope } } = await openLive(jwt, projectId, {
    apply, share: true,
    resolve: (p, { name }) => {
      const chosen = cname(compositionOrExit(p.compositions, options.comp, name));
      return { comp: chosen, scope: resolveSequenceScope(p, { sequence: options.sequence, composition: chosen }) };
    },
  });
  return {
    project: scopedProject(whole, scope), name: projectInfo.name, comp, fetcher, projectId, dataToml, end: () => store.discard(projectId),
    check: ({ project }) => store.gate(projectId, project),
    save: async (_, { project, history }) => {
      if (await editorHolding(projectId)) throw new Refused("Nothing was saved: the editor has opened this project while the edits were worked out. Run it again, and they go through it");
      await saveLiveEdit({ store, projectId, project, history, apply: true, way: "direct", note: { ops: ["tidy"] } });
    },
    ignore: (b) => Promise.resolve(addIgnore(projectId, ignoredRow({ ...b, comp }))),
  };
}

const counted = (list: readonly string[]): string => {
  const n = new Map<string, number>();
  for (const x of list) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([x, k]) => `${k} ${x}`).join("; ") || "none";
};

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
