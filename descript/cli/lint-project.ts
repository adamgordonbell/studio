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
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId, transcriptSequence } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { leftOutLines, resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { seedSourceAudio, resolveProjectEnergy, resolveTrackEnergyAsync, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio, assetAudioIdentity } from "../lib/descript-api.js";
import type { AudioFetcher, EnergyMap } from "../lib/audio/audio-energy.js";
import { onlyAsked, allRules, runLint, planFixRuns, anyRuleReads, isDocOnly, type LintResult, type LintSupplied, type Rule } from "../lib/lint/index.js";
import { currentRule, type RuleName } from "../lib/lint/rule-names.js";
import type { Edit } from "../lib/store/types.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { stampRun } from "../lib/fst/run-check.js";
import { fixOp, rewritesStoredText, type FixOp } from "../lib/fst/fix-ops.js";

/** Rules whose fix is not a composition's: an id doubled across the document (the twins usually sit
 *  in two compositions, so one alone shows nothing), or the sequence's stored text and the tracks. */
const PROJECT_FIXES = new Set<RuleName>(["doc-duplicate-effect-id", "doc-duplicate-card-layer-id", "seq-alignment-source-schema", "seq-stored-vs-rebuilt", "tau-text-drift", "track-speaker-change-break"]);

const NO_REWRITE = { rebuild: "none" } as FixOp;
import { dataTomlOfProject } from "./open-episode.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";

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
  typed !== undefined && rules.every((r) => PROJECT_FIXES.has(r.name));

/** The document with only the composition of that id; whole where none is given. Sequences and tracks stay. */
export const narrowTo = (doc: DescriptDocument, compositionId: string | undefined): DescriptDocument =>
  compositionId === undefined ? doc : { ...doc, compositions: doc.compositions.filter((c) => c.id === compositionId) };

/** A run's findings rule by rule, then the summary, as printed. Knows nothing of --fix. */
export function lintReportLines(result: Pick<LintResult, "issuesByRule" | "total" | "fixable" | "skipped">, rules: Rule[]): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    const issues = result.issuesByRule.get(rule.name) ?? [];
    if (issues.length === 0) continue;
    out.push(`\n[${rule.name}] ${issues.length} issue(s):`);
    for (const issue of issues) out.push(`  ${issue.severity.toUpperCase()}${issue.location ? ` @ ${issue.location}` : ""}${issue.fixable ? " (fixable)" : ""}`, `    ${findingText(issue)}`);
  }
  out.push(`\n--- Summary ---`, `Total issues: ${result.total}  (${result.fixable} fixable)`);
  // A rule that could not look is not a clean rule: say which, and what it was missing.
  for (const [name, layers] of result.skipped) out.push(`NOT RUN: ${name} — needs ${layers.join(", ")}, which this run could not resolve`);
  if (result.total === 0) out.push(result.skipped.size ? "No issues from the rules that ran." : "Clean.");
  return out;
}

/** The exit code of a run that only reports: 1 with any finding of severity "error" (what `validate`
 *  and the save gate call broken), 0 with warnings or none. A rule that could not run is not an
 *  error. Not for a run that plans or saves fixes: that exits by its save verdict (cli/live-edit.ts). */
export const lintExit = (issuesByRule: LintResult["issuesByRule"]): 0 | 1 =>
  [...issuesByRule.values()].some((issues) => issues.some((i) => i.severity === "error")) ? 1 : 0;

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["rule", "composition", "sequence"], reads: ["draft", "transcript"], readLists: ["sources"], booleans: ["fix", "dry-run", "force", "no-sync", ...GATE_FLAGS] });
  const dryRun = "dry-run" in options;
  const fix = "fix" in options || dryRun;
  const force = "force" in options;

  if (positional.length === 0) {
    console.error("Usage: descript lint <project-id-or-url> [--fix [--dry-run]] [--rule <name>[,<name>…]] [--composition <name>] [--sources <files|dirs>]");
    console.error("--fix works in one composition: name it with --composition where the project has several.");
    console.error("\nAvailable rules:");
    for (const r of allRules) console.error(`  ${r.name} — ${r.description}`);
    process.exit(2);
  }

  const selected = selectRules(allRules, options.rule);
  if ("unknown" in selected) {
    console.error(`Unknown rule: "${selected.unknown.join(", ")}"`);
    console.error("Available rules: " + allRules.map((r) => r.name).join(", "));
    process.exit(2);
  }
  const { rules, named, typed } = selected;

  const { jwt, projectId } = await resolveProjectId(positional[0]);
  // the episode whose files follow a fix, asked before anything is written
  const episodeToml = fix && !("no-sync" in options) ? dataTomlOfProject(projectId) : null;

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
      process.exit(2);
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
      process.exit(2);
    }
    const seqs = resolveProject(rawDoc).sequences;
    const picked = transcriptSequence(seqs, options.sequence);
    if ("error" in picked) {
      console.error(`\n${picked.error}`);
      process.exit(2);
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

  console.log(`\n3. Running ${rules.length} rule(s)...`);
  const full = runLint(doc, rules, { whole: rawDoc, mix: audio, tracks, projectId, ...paired });
  const result = typed ? onlyAsked(full, typed) : full;

  for (const line of lintReportLines(result, rules)) console.log(line);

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
    if (r.fixOptIn && !named.has(r.name) && (result.issuesByRule.get(r.name) ?? []).some((i) => i.fixable)) {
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
      for (const issue of issues) console.log(`   [${rule.name}] ${issue.location ?? ""} ${findingText(issue)}`);
    }
  }

  // asked before the save, of the document as loaded (lib/episode/follow.ts)
  const inStepBefore = episodeToml && !dryRun ? compositionsInStep(episodeToml, project.doc) : [];
  // A fix that rewrites stored sequence text where no row records it says so in the note: an
  // earlier run's undo is not exact past it (lib/fst/fix-ops.ts, cli/revert.ts).
  // (the rules collectFixEdits took edits from, by its own conditions)
  const contributed = rules.filter((r) => r.fix && r.class === "assertion" && r.autoFix !== false && (!r.fixOptIn || named.has(r.name)) && (result.issuesByRule.get(r.name) ?? []).length > 0);
  const rewrote = edits.length > 0 && contributed.some((r) => rewritesStoredText(fixOp(`lint:${r.name}`) ?? NO_REWRITE));
  const saved = await finishLiveEdit({
    store, projectId, project: updated, apply: !dryRun, forcePastGate: force, toSave: "run with --fix to save",
    note: { ops: rewrote ? ["lint-fix", "seq-rewrite"] : ["lint-fix"] },
    // what makes a fix undoable later (FST's History, `descript revert`)
    history: applied.map((r) => ({ what: r.op, rows: () => stampRun(manualEntriesForEdits(r.pre, r.edits, { op: r.op }), r.pre) })),
  });
  if (!saved) return;

  // A fix can change the sequence's words or what a composition plays: the episode's files follow.
  if (episodeToml) followEpisode(episodeToml, inStepBefore);

  console.log(`\nDone. Re-run lint to confirm.`);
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
    case "removeCompositionFeatures":
      return `removeCompositionFeatures: composition "${compName(edit.compositionId)}" ${edit.features.join(", ")}`;
    default:
      return JSON.stringify(edit).slice(0, 200);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
