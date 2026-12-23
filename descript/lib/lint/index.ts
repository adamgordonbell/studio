/**
 * lint/index.ts — Rule registry and runner.
 */

import { findingText } from "./finding-time.js";
import { must } from "../maps.js";
import { notBefore, type ProblemId } from "../no-new.js";
import type { RulePayloads } from "./payloads.js";
import type { Rule, Issue } from "./types.js";
import { ruleAsked, type LiveRule } from "./rule-names.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import { appProblems } from "../app-validate.js";
import { layersOf } from "./types.js";
import { lintPlan, runRule, type LayerName, type LintSources } from "./inputs.js";
import type { LintReuse, ReuseStats } from "./reuse.js";
import { alignmentWordOverlongRule } from "./rules/alignment-word-overlong.js";
import { tauOverhangRule } from "./rules/tau-overhang.js";
import { alignmentSuspectGapRule } from "./rules/alignment-suspect-gap.js";
import { anchorLocationFractionalRule } from "./rules/anchor-location-fractional.js";
import { tauTextDriftRule } from "./rules/tau-text-drift.js";
import { tauPertrackSourceRule } from "./rules/tau-pertrack-source.js";
import { tauSuspectGapRule } from "./rules/tau-suspect-gap.js";
import { tauSuspectSeamRule } from "./rules/tau-suspect-seam.js";
import { tauCutSoundRule } from "./rules/tau-cut-sound.js";
import { tauCrosstalkRule } from "./rules/tau-crosstalk.js";
import { tauTightSeamRule } from "./rules/tau-tight-seam.js";
import { tauFillerRule } from "./rules/tau-filler.js";
import { tauStrikeRule } from "./rules/tau-strike.js";
import { tauTrimCandidateRule } from "./rules/tau-trim-candidate.js";
import { compShortenGapsFlagRule } from "./rules/comp-shorten-gaps-flag.js";
import { docDuplicateEffectIdRule } from "./rules/doc-duplicate-effect-id.js";
import { docDuplicateCardLayerIdRule } from "./rules/doc-duplicate-card-layer-id.js";
import { seqAlignmentSourceSchemaRule } from "./rules/seq-alignment-source-schema.js";
import { seqBreaksNotOursRule } from "./rules/seq-breaks-not-ours.js";
import { seqStoredVsRebuiltRule } from "./rules/seq-stored-vs-rebuilt.js";
import { seqTextUnpairableRule } from "./rules/seq-text-unpairable.js";
import { compComponentsUnorderedRule } from "./rules/comp-components-unordered.js";
import { trackSyncRule } from "./rules/track-sync.js";
import { tauIdUniqueRule } from "./rules/tau-id-unique.js";
import { trackDurationDriftRule } from "./rules/track-duration-drift.js";
import { trackClipUnprovenRule } from "./rules/track-clip-unproven.js";
import { trackSpeakerChangeBreakRule } from "./rules/track-speaker-change-break.js";
import { tauContiguousSplitRule } from "./rules/tau-contiguous-split.js";
import { tauSuspectSliverRule } from "./rules/tau-suspect-sliver.js";
import { tauSilenceRule } from "./rules/tau-silence.js";
import { compVideoCardNoSourceRule } from "./rules/comp-video-card-no-source.js";
import { docDuplicateSceneIdRule } from "./rules/doc-duplicate-scene-id.js";
import { compDraftMissingRule } from "./rules/comp-draft-missing.js";
import { seqTranscriptDriftRule } from "./rules/seq-transcript-drift.js";
import { seqSoloWordDroppedRule } from "./rules/seq-solo-word-dropped.js";

// The two audible-cut rules are COMPLEMENTARY, not duplicates, so both register:
//   - tau-cut-sound: an edge that lands on audible sound on some track (the clip's own word
//     or breath, or the other speaker's), with the fix it has on offer.
//   - tau-suspect-seam: a clean-edged join that removed the breath (same speaker
//     loud both sides). On a label-driven build the cuts are clean, so this is
//     the dominant residual, and an edge-level check can't see it.
// tau-midword-cut and then tau-energy-cut (an edge in the loud third of an alignment word)
// were each subsumed by the rule after them and removed; rows stored under tau-energy-cut are read
// as tau-cut-sound's (rule-names.ts RETIRED).
export const allRules: Rule[] = [
  alignmentWordOverlongRule,
  tauOverhangRule,
  alignmentSuspectGapRule,
  anchorLocationFractionalRule,
  tauTextDriftRule,
  tauPertrackSourceRule,
  tauSuspectGapRule,
  tauSuspectSeamRule,
  tauCutSoundRule,
  tauCrosstalkRule,
  tauTightSeamRule,
  tauFillerRule,
  tauStrikeRule,
  tauTrimCandidateRule,
  compShortenGapsFlagRule,
  docDuplicateEffectIdRule,
  docDuplicateCardLayerIdRule,
  seqAlignmentSourceSchemaRule,
  seqStoredVsRebuiltRule,
  seqBreaksNotOursRule,
  seqTextUnpairableRule,
  compComponentsUnorderedRule,
  trackSyncRule,
  trackDurationDriftRule,
  trackClipUnprovenRule,
  trackSpeakerChangeBreakRule,
  tauIdUniqueRule,
  tauContiguousSplitRule,
  tauSuspectSliverRule,
  tauSilenceRule,
  compVideoCardNoSourceRule,
  docDuplicateSceneIdRule,
  compDraftMissingRule,
  seqTranscriptDriftRule,
  seqSoloWordDroppedRule,
];

/** The rules the editor re-runs after every edit (cli/fst-serve.ts): every rule but the CLI-only ones. */
export const liveRules: Rule[] = allRules.filter((r) => !r.cliOnly);

/**
 * The save gate: the assertion rules whose finding means the STORED document is one Descript
 * rejects outright (DocumentInvalidError: duplicate card-layer ids, unordered components) or
 * misroutes silently (duplicate tau / scene ids, a video card with no picture source). Duplicate
 * effect ids are stricter than the app on purpose: older builds refused every edit over one, the
 * current build lets effects share an id (lib/app-validate.ts), and we still never write one. Pure structure, no audio, milliseconds on a full episode. `ProjectStore.save`
 * refuses to commit while any of them fires (`--force` downgrades to a warning) and `descript
 * validate` reports them — until 2026-09-26 these rules only ran under `descript lint`, and a
 * copy-composition that duplicated 22 card-layer ids sailed through the save gate and locked
 * a real video project and every clone of it.
 */
export const saveGateRules: Rule<Exclude<GateRule, "tau-text-drift">>[] = [
  docDuplicateEffectIdRule,
  docDuplicateCardLayerIdRule,
  docDuplicateSceneIdRule,
  tauIdUniqueRule,
  compComponentsUnorderedRule,
  compVideoCardNoSourceRule,
];

/**
 * The save gate's NO-NEW rules: a finding here makes Descript refuse edits ("Document has corrupt
 * text/audio alignment data", at load and on every edit — whatever `validity.isAlignmentValid`
 * says), but a project may already carry some, so the gate blocks only findings the save
 * INTRODUCES, keyed per scene + tau. That keeps a repair save possible on a drifted project while
 * making it impossible to add drift. Added 2026-09-27: an FST trim that extended a tau kept its
 * old text, a take swap left 8 taus wordless, and 12 drifted taus bricked a real video project.
 */
export const saveGateNoNewRules: Rule<"tau-text-drift">[] = [tauTextDriftRule];

type GateRule = "doc-duplicate-effect-id" | "doc-duplicate-card-layer-id" | "doc-duplicate-scene-id" | "tau-id-unique" | "comp-components-unordered" | "comp-video-card-no-source" | "tau-text-drift";

/** What each rule of the gate found, by id (lib/no-new.ts), and `app`: the key the app's own check has
 *  for the same problem (lib/app-validate.ts), so that it is said once. */
const GATE_ID: { [R in GateRule]: (d: RulePayloads[R]) => ProblemId & { app?: string } } = {
  "doc-duplicate-effect-id": (d) => ({ key: d.effectId, count: d.occurrences, app: `shared id:${d.effectId}` }),
  "doc-duplicate-card-layer-id": (d) => ({ key: d.layerId, count: d.occurrences, app: `shared id:${d.layerId}` }),
  "doc-duplicate-scene-id": (d) => ({ key: d.id, app: `shared id:${d.id}` }),
  "tau-id-unique": (d) => ({ key: d.tauId, app: `shared id:${d.tauId}` }),
  "comp-components-unordered": (d) => ({ key: `${d.compositionId}:${d.track}` }),
  "comp-video-card-no-source": (d) => ({ key: `${d.compositionId}:${d.cardId}` }),
  "tau-text-drift": (d) => ({ key: `${d.sceneId ?? d.layer}:${d.tauId ?? ""}`, app: `text:${d.tauId}` }),
};
function gateId<R extends GateRule>(issue: Issue<R>): ProblemId & { app?: string } {
  const id = GATE_ID[issue.rule](must(issue.data, `payload on a ${issue.rule} finding`));
  return { ...id, key: `${issue.rule}:${id.key}` };
}

/** What the app would reject the document for (lib/app-validate.ts), but for what the rules have
 *  said (`said`: their keys). No-new, like the rules above: a project the app rejects today can
 *  still be repaired one save at a time. */
function newAppProblems(doc: DescriptDocument, baseline: DescriptDocument | undefined, said: ReadonlySet<string | undefined>): string[] {
  const problems = appProblems(doc).filter((p) => !said.has(p.key));
  if (problems.length === 0) return [];
  return notBefore(problems, baseline ? appProblems(baseline) : [], (p) => p).map((p) => `app would reject: ${p.message}`);
}

export interface SaveLintOptions {
  /** A finding of `saveGateRules` that the baseline has too is not reported. They
   *  are refused even when old because most edits name their clip by id, and a doubled id sends the
   *  edit to the wrong copy. For an edit that names no clip by id, or that repairs those ids. */
  oldFindingsOk?: boolean;
}

/** Run the save gate against a raw document: the rules, then the app's own check. Returns one line per finding ("rule: message"),
 *  empty when the document is clean. With `baseline` (the document as loaded), the no-new rules
 *  report only findings absent from it; without one (`descript validate`) they report everything. */
export function lintForSave(doc: DescriptDocument, baseline?: DescriptDocument, opts: SaveLintOptions = {}): string[] {
  const out: string[] = [];
  const said = new Set<string | undefined>();
  const check = <R extends GateRule>(rules: readonly Rule<R>[], held: DescriptDocument | undefined): void => {
    const found = (d: DescriptDocument): Issue<R>[] => rules.flatMap((rule) => runRule(rule, d));
    for (const issue of notBefore(found(doc), held ? found(held) : [], gateId)) {
      out.push(`${issue.rule}: ${findingText(issue)}`);
      said.add(gateId(issue).app);
    }
  };
  check(saveGateRules, opts.oldFindingsOk ? baseline : undefined);
  check(saveGateNoNewRules, baseline);
  return [...out, ...newAppProblems(doc, baseline, said)];
}

/** What a run may be given besides the document (lint/inputs.ts). */
export type LintSupplied = Omit<LintSources, "doc">;

export interface LintResult {
  issuesByRule: Map<LiveRule, Issue[]>;
  total: number;
  fixable: number;
  /** Rules that did NOT run, with the layers they need that this run could not supply (no
   *  source audio). They have an empty entry in `issuesByRule`; this is how to tell that
   *  empty from "ran and found nothing". */
  skipped: Map<LiveRule, LayerName[]>;
  /** Per-rule wall ms (runLintYielding only) — the server logs the slow ones per relint. */
  msByRule?: Map<LiveRule, number>;
  /** ms spent inside rule.check, summed — vs the caller's wall clock, the difference is
   *  time the yields handed to other requests (the client's post-edit refresh). */
  ruleMs?: number;
  /** What the run took from the last one (only when given a LintReuse; lint/reuse.ts). */
  reuse?: ReuseStats;
  /** The run was ended early by `opts.stop`: the result is partial. */
  stopped?: boolean;
}

/** A run's result with only the findings the names someone typed ask for: a name that is one
 *  category of a rule (`tau-continuer`) keeps that category, unless the rule is also named. */
export function onlyAsked(result: LintResult, names: readonly string[]): LintResult {
  const asked = names.map(ruleAsked);
  const issuesByRule = new Map([...result.issuesByRule].map(([rule, issues]) => {
    const cats = asked.filter((a) => a.rule === rule).map((a) => a.category);
    return [rule, cats.includes(undefined) ? issues : issues.filter((i) => cats.includes((i.data as { category?: string } | undefined)?.category))];
  }));
  const kept = [...issuesByRule.values()].flat();
  return { ...result, issuesByRule, total: kept.length, fixable: kept.filter((i) => i.fixable).length };
}

/** Options for a run. `reuse`: keep what this run finds and take what the last run found for
 *  the rules whose inputs did not change (lint/reuse.ts) — for a caller that relints the same
 *  project again and again (the editor). */
export interface LintRunOptions {
  reuse?: LintReuse;
  /** runLintYielding only: asked between rules; true ends the run there (`stopped` is set and
   *  the result is partial). For a background run that a newer edit makes pointless. */
  stop?: () => boolean;
}

/** The plan's check, through the caller's LintReuse when it has one and the plan allows it. */
function planned(src: LintSources, opts: LintRunOptions) {
  const plan = lintPlan(src);
  if (!opts.reuse || plan.split) return { check: plan.check, stats: undefined };
  return opts.reuse.session(src, plan.inp, plan.check);
}

/** Run all rules' check phase against the raw document. The inputs are built once and shared
 *  by every rule; supply `tracks` / `mix` only when a selected rule reads them (see
 *  `anyRuleReads`), since resolving them means decoding or downloading audio. */
export function runLint(doc: DescriptDocument, rules: Rule[] = allRules, supplied: LintSupplied = {}, opts: LintRunOptions = {}): LintResult {
  const src = { doc, ...supplied };
  const plan = planned(src, opts);
  const issuesByRule = new Map<LiveRule, Issue[]>();
  const skipped = new Map<LiveRule, LayerName[]>();
  let total = 0;
  let fixable = 0;
  for (const rule of rules) {
    const r = plan.check(rule);
    if ("missing" in r) skipped.set(rule.name, r.missing);
    const issues = "issues" in r ? r.issues : [];
    issuesByRule.set(rule.name, issues);
    total += issues.length;
    fixable += issues.filter((i) => i.fixable).length;
  }
  return { issuesByRule, total, fixable, skipped, ...(plan.stats ? { reuse: plan.stats } : {}) };
}

/** runLint, yielding the event loop between rules. For servers (fst-serve runs a
 *  full pass after every edit on the write chain): the sync pass is a ~1s solid
 *  block during which every in-flight request — /segments, /audio playback —
 *  stalls; yielded, the worst stall is the single slowest rule (~250ms). */
export async function runLintYielding(
  doc: DescriptDocument,
  rules: Rule[] = allRules,
  supplied: LintSupplied = {},
  opts: LintRunOptions = {},
): Promise<LintResult> {
  const src = { doc, ...supplied };
  const plan = planned(src, opts);
  const issuesByRule = new Map<LiveRule, Issue[]>();
  const skipped = new Map<LiveRule, LayerName[]>();
  const msByRule = new Map<LiveRule, number>();
  let total = 0;
  let fixable = 0;
  let ruleMs = 0;
  for (const rule of rules) {
    await new Promise((r) => setImmediate(r));
    if (opts.stop?.()) return { issuesByRule, total, fixable, skipped, msByRule, ruleMs, stopped: true };
    const t0 = performance.now();
    const r = plan.check(rule);
    const ms = performance.now() - t0;
    if ("missing" in r) skipped.set(rule.name, r.missing);
    const issues = "issues" in r ? r.issues : [];
    msByRule.set(rule.name, ms);
    ruleMs += ms;
    issuesByRule.set(rule.name, issues);
    total += issues.length;
    fixable += issues.filter((i) => i.fixable).length;
  }
  return { issuesByRule, total, fixable, skipped, msByRule, ruleMs, ...(plan.stats ? { reuse: plan.stats } : {}) };
}

/** Build the union of fix Edits from rules eligible for auto-fix. The class
 *  taxonomy is *enforced* here, not just documented: only `assertion` rules
 *  contribute Edits, and an assertion that opts out with `autoFix: false`
 *  (its remedy is upstream) is skipped too. test/fix-ops.test.ts keeps either
 *  kind from having a `fix()` nothing would run. Rules with `fixViaSave: true` contribute
 *  zero Edits (their fix runs through the load+save cycle on its own). */
export function collectFixEdits(
  result: LintResult,
  project: ResolvedProject,
  rules: Rule[] = allRules,
  /** Rules the caller named. A `fixOptIn` rule contributes edits only when named here. */
  named: ReadonlySet<LiveRule> = new Set(),
): Edit[] {
  const edits: Edit[] = [];
  for (const rule of rules) {
    const issues = result.issuesByRule.get(rule.name) ?? [];
    if (issues.length === 0) continue;
    if (rule.class !== "assertion") continue; // suspicions are listen-first — never auto-fix
    if (rule.autoFix === false) continue; // the remedy is upstream
    if (rule.fixOptIn && !named.has(rule.name)) continue; // only when asked for by name
    if (rule.fix) edits.push(...rule.fix(project, issues));
  }
  return edits;
}

/** The fix edits as the runs the action log records them in: every rule's fix together as one
 *  run (op "lint-fix"), then each named opt-in rule's fix as its own run (op `lint:<rule>`), so
 *  `descript revert --op lint:<rule>` undoes that one rule's fix and nothing else. Apply them
 *  in this order and stamp each run against the document as it stood before it. */
export function planFixRuns(
  result: LintResult,
  project: ResolvedProject,
  rules: Rule[] = allRules,
  named: ReadonlySet<LiveRule> = new Set(),
): { op: string; edits: Edit[] }[] {
  const own = rules.filter((r) => r.fixOptIn);
  const runs = [{ op: "lint-fix", edits: collectFixEdits(result, project, rules.filter((r) => !r.fixOptIn), named) }];
  for (const r of own) runs.push({ op: `lint:${r.name}`, edits: collectFixEdits(result, project, [r], named) });
  return runs.filter((r) => r.edits.length > 0);
}

/** True if any selected rule reads this layer, required or not — the caller uses it to skip
 *  resolving source audio (a download or file decode) for runs that never look at it. */
export function anyRuleReads(layer: LayerName, rules: Rule[] = allRules): boolean {
  return rules.some((r) => layersOf(r).includes(layer));
}

/** Is the layer worked out from the document alone? A new layer has to say. */
const FROM_DOC: Record<LayerName, boolean> = { project: true, clocks: true, tracks: false, mix: false, labels: false, drafts: false, transcripts: false, trimCandidates: false };

/** A rule that reads only the document and what is derived from it — safe to re-run on an
 *  edited document without re-resolving audio. */
export const isDocOnly = (rule: Rule): boolean => layersOf(rule).every((l) => FROM_DOC[l]);

export type { Rule, Issue, IssueData, Severity } from "./types.js";
export { issuesOf, defineRule, layersOf } from "./types.js";
export { lintInputs, runRule } from "./inputs.js";
export { LintReuse, type ReuseStats } from "./reuse.js";
export type { LintInputs, LintSources, LayerName } from "./inputs.js";
