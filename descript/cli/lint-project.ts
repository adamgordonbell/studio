#!/usr/bin/env tsx
/**
 * lint-project.ts — Run lint rules against a Descript project.
 *
 * Usage:
 *   descript lint <project-id-or-url>            # check + report
 *   descript lint <project-id-or-url> --fix      # apply auto-fixable rules (an opt-in rule's fix
 *                                                #   only with --rule <it>: track-speaker-change-break)
 *   descript lint <project-id-or-url> --fix --dry-run   # plan the fix: print the edits and
 *                                                       # the re-check of the repaired doc, save nothing
 *   descript lint <project-id-or-url> --rule <name>[,<name>…]  # run only these rules (the save gate
 *                                                   checks the whole doc, so co-occurring errors are fixed together)
 *   descript lint <project-id-or-url> --composition <name>  # one composition only
 *   descript lint <project-id-or-url> --sources <files|dirs>  # local WAVs for per-track rules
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
 * An unknown name is an ERROR listing the real ones. It used to be accepted and then
 * silently ignored, which reports a full-project lint under a flag that says otherwise.
 *
 * Per-track audio rules (tau-crosstalk, tau-continuer) need per-speaker audio.
 * Pass --sources to point at local WAVs; without it, per-track energy is fetched
 * from Descript (the same path the edit ops use), so those rules still run
 * instead of silently reporting a false clean.
 */

import path from "node:path";
import fs from "node:fs";
import { registerDraft, registerTranscript } from "../lib/build/draft-registry.js";
import { parseArgs, resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { resolveSourceAudio, resolveProjectEnergy, resolveTrackEnergyAsync, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import type { AudioFetcher, EnergyMap } from "../lib/audio/audio-energy.js";
import { allRules, runLint, planFixRuns, anyRuleReads, isDocOnly } from "../lib/lint/index.js";
import type { Edit } from "../lib/store/types.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved } from "../lib/fst/resolved.js";
import { stampRun } from "../lib/fst/run-check.js";
import { fixOp, rewritesStoredText, type FixOp } from "../lib/fst/fix-ops.js";

const NO_REWRITE = { rebuild: "none" } as FixOp;
import { dataTomlForProject } from "../lib/episode/pointers.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import type { ResolvedProject } from "../lib/types.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["rule", "sources", "composition", "draft", "transcript", "sequence"]);
  const dryRun = "dry-run" in options;
  const fix = "fix" in options || dryRun;
  const force = "force" in options;
  const ruleFilter = options.rule;

  if (positional.length === 0) {
    console.error("Usage: descript lint <project-id-or-url> [--fix [--dry-run]] [--rule <name>[,<name>…]] [--composition <name>] [--sources <files|dirs>]");
    console.error("\nAvailable rules:");
    for (const r of allRules) console.error(`  ${r.name} — ${r.description}`);
    process.exit(1);
  }

  const ruleNames = ruleFilter ? ruleFilter.split(",").map((n) => n.trim()) : undefined;
  const unknown = ruleNames?.filter((n) => !allRules.some((r) => r.name === n)) ?? [];
  const rules = ruleNames ? allRules.filter((r) => ruleNames.includes(r.name)) : allRules;
  if (rules.length === 0 || unknown.length > 0) {
    console.error(`Unknown rule: "${unknown.join(", ") || ruleFilter}"`);
    console.error("Available rules: " + allRules.map((r) => r.name).join(", "));
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(positional[0]);
  // the return gate, before --fix writes: is the stored sequence text still ours? (cli/return-gate.ts)
  if (fix) await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun, force });

  // Phase 1: check phase reads RAW server state (pre-clamp). We use
  // createBackup so resolveProject's in-place mutations don't hide the
  // corruption we want to surface.
  console.log("\n2. Fetching project (raw, pre-clamp)...");
  const { doc: rawDoc, project: projectInfo } = await createBackup(jwt, projectId, { force });

  console.log(`   Project: "${projectInfo.name}"`);

  // Narrow to one composition, if asked. Shallow copy — the rules read the doc and never
  // write it, and `createBackup`'s doc is ours alone, but rebuilding the reference keeps
  // the unfiltered original available and makes the narrowing obvious at the call sites.
  let doc = rawDoc;
  if (options.composition) {
    const names = (rawDoc.compositions ?? []).map((c) => c.name ?? "?");
    const kept = (rawDoc.compositions ?? []).filter((c) => c.name === options.composition);
    if (kept.length === 0) {
      console.error(`\nUnknown composition: "${options.composition}"`);
      console.error(`Compositions in this project: ${names.map((n) => JSON.stringify(n)).join(", ")}`);
      process.exit(1);
    }
    doc = { ...rawDoc, compositions: kept };
    const dropped = names.length - kept.length;
    console.log(`   Composition: "${options.composition}"${dropped > 0 ? ` (${dropped} other(s) not linted)` : ""}`);
  }

  // --draft: record which draft a composition was built from (the reference comp-draft-missing
  // holds it to). The composition is --composition, else the draft's file name, as build names it.
  if (options.draft) {
    const comp = options.composition ?? path.basename(options.draft, path.extname(options.draft));
    if (!fs.existsSync(options.draft)) {
      console.error(`\n--draft: no such file: ${options.draft}`);
      process.exit(1);
    }
    registerDraft(projectId, comp, options.draft);
    console.log(`   Draft for "${comp}": ${path.resolve(options.draft)} (recorded)`);
  }

  // --transcript: record the transcript file a sequence's text is meant to match
  // (seq-transcript-drift). The sequence is --sequence, else the multi-track one, as dump picks.
  if (options.transcript) {
    if (!fs.existsSync(options.transcript)) {
      console.error(`\n--transcript: no such file: ${options.transcript}`);
      process.exit(1);
    }
    // on a copy: resolving clamps the doc in place, and the rules must see it as stored
    const seqs = resolveProject(structuredClone(rawDoc)).sequences;
    const labels = seqs.map(sequenceLabel);
    const label = options.sequence ?? sequenceLabel(seqs.find((q) => q.tracks.length >= 2) ?? seqs[0]);
    if (!labels.includes(label)) {
      console.error(`\n--sequence: no sequence "${label}" (have: ${labels.map((l) => JSON.stringify(l)).join(", ")})`);
      process.exit(1);
    }
    registerTranscript(projectId, label, options.transcript);
    console.log(`   Transcript for sequence "${label}": ${path.resolve(options.transcript)} (recorded)`);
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
    const sources = resolveSourceAudio(options.sources, projectId);
    const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);
    if (anyRuleReads("mix", rules)) {
      console.log(
        sources.length > 0
          ? `   [audio] energy from ${sources.length} local source file(s)`
          : `   [audio] downloading ${refIds.size} ref(s) from Descript`,
      );
      audio = await resolveProjectEnergy(project, refIds, { sources, fetcher });
    }
    // Per-track energy (per-speaker): prefer local source WAVs (--sources), else
    // fetch each track's asset from Descript via the fetcher — the same path the
    // edit ops use. Passing only local WAVs here (the old resolveTrackEnergy) made
    // per-track rules report a false clean on any project without a source manifest.
    if (anyRuleReads("tracks", rules)) {
      tracks = await resolveTrackEnergyAsync(project, { sources, fetcher });
      console.log(
        tracks.length > 0
          ? `   [audio] per-track energy for ${tracks.map((t) => t.name).join(", ")}` +
              (sources.length > 0 ? "" : " (fetched from Descript)")
          : `   [audio] per-track rules skipped — no per-track audio available`,
      );
    }
  }

  console.log(`\n3. Running ${rules.length} rule(s)...`);
  const result = runLint(doc, rules, { mix: audio, tracks, projectId });

  // Report
  for (const rule of rules) {
    const issues = result.issuesByRule.get(rule.name) ?? [];
    if (issues.length === 0) continue;
    console.log(`\n[${rule.name}] ${issues.length} issue(s):`);
    for (const issue of issues) {
      const tag = issue.severity.toUpperCase();
      const loc = issue.location ? ` @ ${issue.location}` : "";
      const fixTag = issue.fixable ? " (fixable)" : "";
      console.log(`  ${tag}${loc}${fixTag}`);
      console.log(`    ${issue.message}`);
    }
  }

  console.log(`\n--- Summary ---`);
  console.log(`Total issues: ${result.total}  (${result.fixable} fixable)`);
  // A rule that could not look is not a clean rule: say which, and what it was missing.
  for (const [name, layers] of result.skipped) console.log(`NOT RUN: ${name} — needs ${layers.join(", ")}, which this run could not resolve`);

  if (result.total === 0) {
    console.log(result.skipped.size ? "No issues from the rules that ran." : "Clean.");
    return;
  }

  if (!fix) {
    console.log("\nRun with --fix to apply auto-fixable rules.");
    return;
  }

  // Phase 2: load via store (clamp + resolve), collect Edits, apply, save.
  console.log(dryRun ? `\n4. Planning fixes (dry run — nothing is saved)...` : `\n4. Applying fixes...`);
  const store = new ProjectStore(jwt);
  const { project } = await store.load(projectId, { force });

  // Re-run check on the just-loaded RAW doc isn't necessary — but we do need
  // to translate the original raw-phase issues to fix-phase Edits using the
  // resolved project. The data payload on each Issue carries the rule's
  // tau/ref identifiers, so fix() can find them in the clamped project.
  const runs = planFixRuns(result, project, rules, new Set(rules.filter((r) => ruleNames?.includes(r.name)).map((r) => r.name)));
  const edits = runs.flatMap((r) => r.edits);
  for (const r of rules) {
    if (r.fixOptIn && !ruleNames?.includes(r.name) && (result.issuesByRule.get(r.name) ?? []).some((i) => i.fixable)) {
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
    // Show what the repaired document would lint as, under the same rules (doc-only: the
    // audio arrays were computed for the original taus, and a fix can change them).
    const after = runLint(updated.doc, rules.filter(isDocOnly), { projectId });
    console.log(`\n5. Re-check of the repaired document (doc-only rules): ${after.total} issue(s)`);
    for (const rule of rules) {
      const issues = after.issuesByRule.get(rule.name) ?? [];
      for (const issue of issues) console.log(`   [${rule.name}] ${issue.location ?? ""} ${issue.message}`);
    }
    console.log(`\n--dry-run: no changes applied. Run with --fix to save.`);
    return;
  }

  console.log(`\n5. Saving...`);
  // asked before the save, of the document as loaded (lib/episode/follow.ts)
  const episodeToml = dataTomlForProject(projectId);
  const inStepBefore = episodeToml ? compositionsInStep(episodeToml, project.doc) : [];
  // A fix that rewrites stored sequence text where no row records it says so in the note: an
  // earlier run's undo is not exact past it (lib/fst/fix-ops.ts, cli/revert.ts).
  // (the rules collectFixEdits took edits from, by its own conditions)
  const contributed = rules.filter((r) => r.fix && r.class === "assertion" && r.autoFix !== false && (!r.fixOptIn || ruleNames?.includes(r.name)) && (result.issuesByRule.get(r.name) ?? []).length > 0);
  const rewrote = edits.length > 0 && contributed.some((r) => rewritesStoredText(fixOp(`lint:${r.name}`) ?? NO_REWRITE));
  await store.save(projectId, updated, { force, note: { ops: rewrote ? ["lint-fix", "seq-rewrite"] : ["lint-fix"] } });

  // What the fixes changed, into the action log: this is what makes a fix undoable later
  // (FST's History, `descript revert`). Best-effort: the save has landed either way.
  try {
    const rows = applied.flatMap((r) => stampRun(manualEntriesForEdits(r.pre, r.edits, { op: r.op }), r.pre));
    if (rows.length) {
      addResolved(projectId, rows);
      console.log(`   Recorded ${rows.length} History ${rows.length === 1 ? "row" : "rows"} (\`descript revert\` undoes them).`);
    }
  } catch (err) {
    console.warn(`   (history: the fixes are saved, but could not be recorded: ${(err as Error).message})`);
  }
  // A fix can change the sequence's words or what a composition plays: the episode's files follow.
  if (episodeToml && !("no-sync" in options)) followEpisode(episodeToml, inStepBefore);

  console.log(`\nDone. Re-run lint to confirm.`);
}

/** One line per planned edit, naming compositions rather than ids where it can. */
function describeEdit(edit: Edit, project: ResolvedProject): string {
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

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
