#!/usr/bin/env tsx
/**
 * lint-project.ts — Run lint rules against a Descript project.
 *
 * Usage:
 *   descript lint <project-id-or-url>            # check + report
 *   descript lint <project-id-or-url> --comp <name> --fix   # apply auto-fixable rules (an opt-in rule's fix
 *                                                #   only with --rule <it>: track-speaker-change-break)
 *   descript lint <project-id-or-url> --comp <name> --fix --dry-run   # plan the fix: print the edits and
 *                                                       # the re-check of the repaired doc, save nothing
 *   descript lint <project-id-or-url> --fix --save-gate [--dry-run]  # repair the damage the save gate finds in the
 *                                                #   whole project (lib/mend.ts), as one save: also damage that stops every save
 *   descript lint <project-id-or-url> --rule <name>[,<name>…]  # run only these rules (the save gate
 *                                                   checks the whole doc, so co-occurring errors are fixed together)
 *   descript lint <project-id-or-url> --composition <name>  # one composition only
 *   descript lint <project-id-or-url> --sources <files|dirs>  # the uploaded files, used in place of downloads
 *   descript lint <project-id-or-url> --draft <path> [--composition <name>]  # record which draft a composition was built from
 *   descript lint <project-id-or-url> --transcript <path> [--sequence <label>]  # record the transcript file a sequence's text matches
 *
 * `--composition` narrows the CHECK to one composition. An episode project normally
 * carries a `<name> pre-edit` rollback snapshot alongside the live comp, and linting
 * both doubles every composition-scoped count — the snapshot is a frozen copy, so its
 * findings are noise you can neither act on nor clear. Sequence and track rules still
 * run: the filter drops other compositions, not the rest of the document. `--fix` is
 * scoped for free, since the fix phase only ever acts on issues the check produced.
 *
 * `--fix` works in one composition: with several in the project and none named it lists them and
 * exits 2; the only one is used without being named. The exception is a run whose every --rule
 * repairs what no one composition owns (PROJECT_FIXES below: ids doubled across the document, the
 * sequence's stored text, the tracks), which takes the whole project. The save gate checks the
 * whole document: while another composition holds an error of a save-gate rule, the fix of this
 * one is refused, and --force saves past it.
 *
 * With one composition and every rule, it also says how that one sounds beside good shows
 * (lib/scorecard.ts): fillers, pauses, holes, noise, room. Figures, not findings; the exit code is the rules'.
 *
 * An unknown name is an ERROR listing the real ones. It used to be accepted and then
 * silently ignored, which reports a full-project lint under a flag that says otherwise.
 *
 * A rule that is gone is still a name: --rule tau-continuer lists the continuers among
 * tau-crosstalk's findings (lib/lint/rule-names.ts).
 *
 * Per-track audio rules (tau-crosstalk) need per-speaker audio.
 * Pass --sources to point at local WAVs; without it, per-track energy is fetched
 * from Descript (the same path the edit ops use), so those rules still run
 * instead of silently reporting a false clean.
 */

import { findingText } from "../lib/lint/finding-time.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { draftPathFor, pairedWith, registerDraft, registerTranscript, transcriptPathFor } from "../lib/build/draft-registry.js";
import { commandFlags, filledIn, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId, transcriptSequence } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { leftOutLines, resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { musicLevels } from "../lib/audio/music-levels.js";
import { musicSounds } from "../lib/audio/music-sounds.js";
import { seedSourceAudio, resolveProjectEnergy, resolveTrackEnergyAsync, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio, assetAudioIdentity } from "../lib/descript-api.js";
import type { AudioFetcher, EnergyMap } from "../lib/audio/audio-energy.js";
import { labelNotes, labelsDirFor } from "../lib/labels.js";
import { RELABEL_HINT } from "../lib/relabel-hint.js";
import { onlyAsked, allRules, runLint, planFixRuns, anyRuleReads, isDocOnly, type LintResult, type LintSupplied, type Rule } from "../lib/lint/index.js";
import { notRunText } from "../lib/lint/inputs.js";
import { currentRule } from "../lib/lint/rule-names.js";
import { repairOf } from "../lib/lint/repairs.js";
import { subjectLabel } from "../lib/lint/subject.js";
import type { Edit } from "../lib/store/types.js";
import { fixOp, rewritesStoredText, type FixOp } from "../lib/fst/fix-ops.js";

const NO_REWRITE = { rebuild: "none" } as FixOp;
import { dataTomlOfProject } from "./open-episode.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { heardPauses } from "../lib/audio/heard-pauses.js";
import { buildWordTimingMap } from "../lib/audio/silence-plan.js";
import { readBaseline } from "../lib/filler-baseline.js";
import { CompView } from "../lib/lint/comp-view.js";
import { roomOfComp } from "../lib/lint/room.js";
import { requireComposition } from "../lib/pick-comp.js";
import { heardIn } from "../lib/plays.js";
import { scorecard } from "../lib/scorecard.js";
import { finishLiveEdit } from "./live-edit.js";
import { byHand, damageOf, repairProject } from "../lib/mend.js";
import { problemLine } from "../lib/save-gate.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { openLive } from "./open-live.js";
import { EXIT, runMain } from "./exit.js";

/** The rules a `--rule a,b` names, each by its current name (a category of a rule means the rule);
 *  every rule without one. Any name that is not a rule: the unknown ones instead. */
export function selectRules(all: Rule[], ruleFlag: string | undefined): { rules: Rule[]; named: ReadonlySet<string>; typed?: string[] } | { unknown: string[] } {
  if (ruleFlag === undefined) return { rules: all, named: new Set() };
  const typed = ruleFlag.split(",").map((n) => n.trim());
  const named = new Set<string>(typed.map((n) => currentRule(n)));
  const unknown = [...named].filter((n) => !all.some((r) => r.name === n));
  return unknown.length ? { unknown } : { rules: all.filter((r) => named.has(r.name)), named, typed };
}

/** Does a --fix of these work on the whole project? Only when each rule was asked for by name and
 *  its fix is not a composition's. Any other fix works in one composition. */
export const fixesWholeProject = ({ rules, typed }: { rules: Rule[]; typed?: string[] }): boolean =>
  typed !== undefined && rules.every((r) => repairOf(r)?.on === "project");

/** The document with only the composition of that id; whole where none is given. Sequences and tracks stay. */
export const narrowTo = (doc: DescriptDocument, compositionId: string | undefined): DescriptDocument =>
  compositionId === undefined ? doc : { ...doc, compositions: doc.compositions.filter((c) => c.id === compositionId) };

/** A run's findings rule by rule, then the summary, as printed. Knows nothing of --fix. */
export function lintReportLines(result: Pick<LintResult, "issuesByRule" | "total" | "fixable" | "notRun">, rules: Rule[], doc: Parameters<typeof subjectLabel>[1]): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    const issues = result.issuesByRule.get(rule.name) ?? [];
    if (issues.length === 0) continue;
    out.push(`\n[${rule.name}] ${issues.length} issue(s):`);
    for (const issue of issues) out.push(`  ${issue.severity.toUpperCase()} @ ${subjectLabel(issue.subject, doc)}${issue.fixable ? " (fixable)" : ""}`, `    ${findingText(issue)}`);
  }
  out.push(`\n--- Summary ---`, `Total issues: ${result.total}  (${result.fixable} fixable)`);
  // A rule that could not look is not a clean rule: say which, and what it was missing.
  for (const [name, missing] of result.notRun) out.push(notRunText(name, missing));
  if (result.total === 0) out.push(result.notRun.size ? "No issues where the rules could look." : "Clean.");
  return out;
}

/** The scorecard of one composition (lib/scorecard.ts). Nothing for one that nobody has cut, or with no words. */
function soundBesideShows(project: ResolvedProject, comp: string, mix: EnergyMap): string[] {
  const { composition, taus } = requireComposition(project.compositions, comp), view = new CompView(composition), heard = heardIn(project, comp);
  if (!view.isCut || heard.words.length === 0) return [];
  return scorecard({ heard, pauses: heardPauses(taus, mix, buildWordTimingMap(project)), room: roomOfComp({ mix, refById: project.mediaRefById }, view), baseline: readBaseline() });
}

/** The exit code of a run that only reports: 1 with any finding of severity "error" (what `validate`
 *  and the save gate call broken), 0 with warnings or none. A rule that could not run is not an
 *  error. Not for a run that plans or saves fixes: that exits by its save verdict (cli/live-edit.ts). */
export const lintExit = (issuesByRule: LintResult["issuesByRule"]): 0 | 1 =>
  [...issuesByRule.values()].some((issues) => issues.some((i) => i.severity === "error")) ? 1 : 0;

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("lint", { values: ["rule", "composition", "sequence"], reads: ["draft", "transcript"], readLists: ["sources"], booleans: ["fix", "dry-run", "force", "no-sync", "save-gate", ...GATE_FLAGS] });
  const dryRun = "dry-run" in options;
  const fix = "fix" in options || dryRun;
  const force = "force" in options;

  if (positional.length === 0) {
    console.error("Usage: descript lint <project-id-or-url> [--fix [--dry-run]] [--rule <name>[,<name>…]] [--composition <name>] [--sources <files|dirs>]");
    console.error("--fix works in one composition: name it with --composition where the project has several.");
    console.error("\nAvailable rules:");
    for (const r of allRules) console.error(`  ${r.name} — ${r.description}`);
    process.exit(EXIT.error);
  }

  const selected = selectRules(allRules, options.rule);
  if ("unknown" in selected) {
    console.error(`Unknown rule: "${selected.unknown.join(", ")}"`);
    console.error("Available rules: " + allRules.map((r) => r.name).join(", "));
    process.exit(EXIT.error);
  }
  const { rules, named, typed } = selected;

  if ("save-gate" in options && (!fix || options.rule || options.composition)) {
    console.error("--save-gate goes with --fix or --dry-run, and takes the whole project: no --rule and no --composition");
    process.exit(EXIT.error);
  }

  const { jwt, projectId } = await resolveProjectId(positional[0]);
  // the episode whose files follow a fix, asked before anything is written
  const episodeToml = fix && !("no-sync" in options) ? dataTomlOfProject(projectId) : null;

  if ("save-gate" in options) return repairDamage(jwt, projectId, { apply: !dryRun, force, episodeToml });

  // The one composition this run is about, if any; its id and its own name.
  const onlyComp = (of: DescriptDocument, projectName: string) =>
    options.composition || (fix && !fixesWholeProject(selected)) ? compositionOrExit(of.compositions ?? [], options.composition, projectName) : undefined;

  // Phase 1: the check reads the project as the server has it. (A resolve works on a repaired copy:
  // the rules get `doc`, never `project.doc`.)
  console.log("\n2. Fetching project (raw, pre-clamp)...");
  const opened = fix ? await openLive(jwt, projectId, { apply: !dryRun, force, resolve: (p, { name }) => onlyComp(p.doc, name) }) : undefined;
  const read = opened ? { doc: opened.stored, project: opened.projectInfo } : await createBackup(jwt, projectId, { force });
  const { doc: rawDoc, project: projectInfo } = read;

  console.log(`   Project: "${projectInfo.name}"`);
  if (!opened) for (const line of leftOutLines(resolveProject(rawDoc))) console.log(`   ⚠ ${line}`); // else the load said it

  // Narrow to one composition, if asked. The unfiltered original stays available as rawDoc.
  let compId: string | undefined;
  const kept = opened ? opened.target : onlyComp(rawDoc, projectInfo.name);
  if (kept) {
    options.composition = kept.name ?? options.composition; // by its own name from here on
    compId = kept.id;
    const dropped = rawDoc.compositions.length - 1;
    console.log(`   Composition: "${options.composition}"${dropped > 0 ? ` (${dropped} other(s) not linted)` : ""}`);
  }
  const doc = narrowTo(rawDoc, compId);

  // What --draft and --transcript pair, for this run alone, in a dry run: it writes nothing.
  const paired: Pick<LintSupplied, "drafts" | "transcripts"> = {};

  // --draft: record which draft a composition was built from (the reference comp-draft-missing
  // holds it to). The composition is --composition, else the draft's file name, as build names it.
  if (options.draft) {
    const comp = options.composition ?? path.basename(options.draft, path.extname(options.draft));
    if (!fs.existsSync(options.draft)) {
      console.error(`\n--draft: no such file: ${options.draft}`);
      process.exit(EXIT.error);
    }
    if (dryRun) paired.drafts = pairedWith(projectId, rawDoc.compositions.flatMap((c) => c.name ?? []), { name: comp, file: options.draft }, draftPathFor);
    else registerDraft(projectId, comp, options.draft);
    console.log(`   Draft for "${comp}": ${options.draft} (${dryRun ? "this run only" : "recorded"})`);
  }

  // --transcript: record the transcript file a sequence's text is meant to match
  // (seq-transcript-drift). The sequence is --sequence, else the multi-track one, as dump picks.
  if (options.transcript) {
    if (!fs.existsSync(options.transcript)) {
      console.error(`\n--transcript: no such file: ${options.transcript}`);
      process.exit(EXIT.error);
    }
    const seqs = resolveProject(rawDoc).sequences;
    const picked = transcriptSequence(seqs, options.sequence);
    if ("error" in picked) {
      console.error(`\n${picked.error}`);
      process.exit(EXIT.error);
    }
    const { label } = picked;
    if (dryRun) paired.transcripts = pairedWith(projectId, seqs.map(sequenceLabel), { name: label, file: options.transcript }, transcriptPathFor);
    else registerTranscript(projectId, label, options.transcript);
    console.log(`   Transcript for sequence "${label}": ${options.transcript} (${dryRun ? "this run only" : "recorded"})`);
  }

  // Resolve source energy ONLY if a selected rule needs it (e.g. tau-suspect-seam),
  // so doc-only lint runs stay fast and offline.
  let audio: EnergyMap | undefined;
  let tracks: TrackEnergy[] | undefined;
  const music = anyRuleReads("music", rules) ? await musicSounds(resolveProject(doc), (g) => downloadMediaAudio(jwt, projectId, g)) : undefined;
  const levels = anyRuleReads("levels", rules) ? await musicLevels(resolveProject(doc), (g) => downloadMediaAudio(jwt, projectId, g)) : undefined;
  if (anyRuleReads("mix", rules) || anyRuleReads("tracks", rules)) {
    const project = resolveProject(doc);
    const refIds = new Set<string>();
    for (const comp of project.compositions)
      for (const t of comp.taus) if (t.audioSegment?.mediaRefId) refIds.add(t.audioSegment.mediaRefId);
    const seeded = await seedSourceAudio(project, options.sources, (g) => assetAudioIdentity(jwt, projectId, g));
    const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);
    if (anyRuleReads("mix", rules)) {
      console.log(
        seeded > 0 ? `   [audio] energy for ${refIds.size} ref(s), ${seeded} local file(s) in place of downloads` : `   [audio] energy for ${refIds.size} ref(s) from Descript's audio`,
      );
      audio = await resolveProjectEnergy(project, refIds, { fetcher });
    }
    // Per-track energy (per-speaker): each track's own asset through the fetcher, the same
    // path the edit ops use.
    if (anyRuleReads("tracks", rules)) {
      tracks = await resolveTrackEnergyAsync(project, { fetcher });
      console.log(
        tracks.length > 0
          ? `   [audio] per-track energy for ${tracks.map((t) => t.name).join(", ")}`
          : `   [audio] per-track rules skipped — no per-track audio available`,
      );
    }
  }

  // the rules on tracks go by the labels, whatever words those were made from
  if (anyRuleReads("labels", rules) || anyRuleReads("tracks", rules)) {
    const notes = labelNotes(resolveProject(doc), labelsDirFor(projectId));
    if (notes.length) console.log(filledIn(`   [label] ⚠ ${notes.join(", ")}: findings that go by them can be wrong at the words that changed, or missing. ${RELABEL_HINT}`));
  }

  console.log(`\n3. Running ${rules.length} rule(s)...`);
  const full = runLint(doc, rules, { whole: rawDoc, mix: audio, tracks, music, levels, projectId, ...paired });
  const result = typed ? onlyAsked(full, typed) : full;

  for (const line of lintReportLines(result, rules, rawDoc)) console.log(line);

  // one composition, checked whole: how it sounds beside good shows. No rule's: it finds nothing, and names no place.
  if (options.composition && !fix && !typed && audio) {
    const lines = soundBesideShows(resolveProject(doc), options.composition, audio);
    if (lines.length > 0) console.log([`\n--- Beside good shows ---`, `${" ".repeat(58)}their range (the middle of each)`, ...lines].join("\n"));
  }

  if (result.total === 0) return;

  if (!opened) {
    console.log("\nRun with --fix to apply auto-fixable rules.");
    process.exitCode = lintExit(result.issuesByRule);
    return;
  }

  // Phase 2: collect Edits on the same load, repaired and resolved; apply, save.
  console.log(dryRun ? `\n4. Planning fixes (dry run — nothing is saved)...` : `\n4. Applying fixes...`);
  const { store, project } = opened;

  // The raw-phase issues become fix-phase Edits using the resolved project. The data payload on each Issue carries the rule's
  // tau/ref identifiers, so fix() can find them in the clamped project.
  const runs = planFixRuns(result, project, rules, new Set(rules.filter((r) => named.has(r.name)).map((r) => r.name)));
  const edits = runs.flatMap((r) => r.edits);
  for (const r of rules) {
    if (repairOf(r)?.optIn && !named.has(r.name) && (result.issuesByRule.get(r.name) ?? []).some((i) => i.fixable)) {
      console.log(`   ${r.name}: not fixed — its fix runs only when named: --fix --rule ${r.name}`);
    }
  }
  console.log(`   ${edits.length} edit(s) from rules with explicit fixes.`);
  if (dryRun) for (const e of edits) console.log(`   - ${describeEdit(e, project)}`);

  // one run after another, each recorded against the document as it stood before it
  let updated = project;
  const applied: { op: string; edits: Edit[]; pre: ResolvedProject }[] = [];
  for (const run of runs) {
    applied.push({ ...run, pre: updated });
    updated = applyEdits(updated, run.edits);
  }

  if (dryRun) {
    // What the repaired document would lint as: the same rules on the same composition, but only the
    // doc-only ones (the audio arrays were computed for the original taus, and a fix can change them).
    const again = rules.filter(isDocOnly);
    const relint = runLint(narrowTo(updated.doc, compId), again, { whole: updated.doc, projectId, ...paired });
    const after = typed ? onlyAsked(relint, typed) : relint;
    const before = again.reduce((n, r) => n + (result.issuesByRule.get(r.name)?.length ?? 0), 0);
    console.log(`\n5. Re-check of the repaired document (doc-only rules): ${after.total} issue(s), ${before} before`);
    for (const rule of rules) {
      const issues = after.issuesByRule.get(rule.name) ?? [];
      for (const issue of issues) console.log(`   [${rule.name}] ${subjectLabel(issue.subject, updated.doc)}: ${findingText(issue)}`);
    }
  }

  // asked before the save, of the document as loaded (lib/episode/follow.ts)
  const inStepBefore = episodeToml && !dryRun ? await compositionsInStep(episodeToml, project.doc) : [];
  // A fix that rewrites stored sequence text where no row records it says so in the note: an
  // earlier run's undo is not exact past it (lib/fst/fix-ops.ts, cli/revert.ts).
  const rewrote = runs.some((run) => run.rules.some((r) => rewritesStoredText(fixOp(`lint:${r}`) ?? NO_REWRITE)));
  const saved = await finishLiveEdit({
    store, projectId, project: updated, apply: !dryRun, forcePastGate: force, toSave: "run with --fix to save",
    note: { ops: rewrote ? ["lint-fix", "seq-rewrite"] : ["lint-fix"] },
    // what makes a fix undoable later (FST's History, `descript revert`)
    history: applied.map(({ op, pre, edits }, i) => ({ op, pre, edits, run: `${i}` })),
    // a fix can change the sequence's words or what a composition plays
    ...(episodeToml ? { follow: { dataToml: episodeToml, inStep: inStepBefore } } : {}),
  });
  if (!saved) return;

  console.log(`\nDone. Re-run lint to confirm.`);
}

/** `--fix --save-gate`: every repair the project's damage has, as one save and one History row. */
async function repairDamage(jwt: string, projectId: string, o: { apply: boolean; force: boolean; episodeToml: string | null }): Promise<void> {
  const { store, project } = await openLive(jwt, projectId, { apply: o.apply, force: o.force, resolve: () => undefined });
  const found = damageOf(project.doc), repair = repairProject(project);
  const list = [...found.stops, ...found.other];
  console.log(`\n${list.length} problem(s) that the save gate finds, ${found.stops.length} of which stop(s) every save:`);
  for (const p of list) console.log(`   ${problemLine(p)}`);
  const left = repair ? repair.left : list;
  if (repair) console.log(`\nRepair: ${repair.mended.join(", ")}`);
  for (const p of left) console.log(`   by hand: ${byHand(p, project.doc, projectId)}`);
  if (!repair) {
    store.discard(projectId);
    if (list.length === 0) return console.log("Nothing to repair.");
    console.error("\nNothing was done: no repair clears any of it.");
    process.exit(EXIT.refused);
  }
  const inStep = o.episodeToml && o.apply ? await compositionsInStep(o.episodeToml, project.doc) : [];
  const updated = applyEdits(project, repair.edits);
  await finishLiveEdit({
    store, projectId, project: updated, apply: o.apply, toSave: "run with --fix to save", oldFindingsOk: true, note: { ops: ["lint-fix"] },
    history: [{ op: "repair", pre: project, rows: () => manualEntriesForEdits(project, repair.edits, { op: "repair" }).map((r) => ({ ...r, mended: repair.mended })) }],
    ...(o.episodeToml ? { follow: { dataToml: o.episodeToml, inStep } } : {}),
  });
}

/** One line per planned edit, naming compositions rather than ids where it can. */
export function describeEdit(edit: Edit, project: ResolvedProject): string {
  const compName = (id: string) => project.doc.compositions?.find((c) => c.id === id)?.name ?? id;
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- names the edits lint fixes plan; every other edit type gets the generic JSON line
  switch (edit.type) {
    case "sortCompositionComponents":
      return `sortCompositionComponents: composition "${compName(edit.compositionId)}" ${edit.track}`;
    case "setVideoCardSource":
      return `setVideoCardSource: composition "${compName(edit.compositionId)}" card ${edit.cardId.slice(0, 8)} → scene ${edit.sequenceSceneId.slice(0, 8)}`;
    case "remintDuplicateCardLayerIds":
      return `remintDuplicateCardLayerIds: ${edit.layerId}`;
    case "remintDuplicateEffectIds":
      return `remintDuplicateEffectIds: ${edit.effectId}`;
    case "setTrackTrailings": {
      const name = project.tracks.find((t) => t.scene.id === edit.sceneId)?.scene.name ?? edit.sceneId;
      return `setTrackTrailings: track "${name}", ${edit.words.length} word(s)`;
    }
    case "setTrackWords": {
      const name = project.tracks.find((t) => t.mediaRef.id === edit.trackMediaRefId)?.scene.name ?? edit.trackMediaRefId;
      return `setTrackWords: track "${name}", ${edit.newWords.length} words`;
    }
    default:
      return JSON.stringify(edit).slice(0, 200);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
