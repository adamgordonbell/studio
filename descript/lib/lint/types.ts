/**
 * lint/types.ts — Shared types for the lint framework.
 *
 * Rules check for problems and (optionally) produce fixes. Two phases:
 *   1. check(inputs) → Issue[] — pure read of the raw document and the layers the rule
 *      declared (lint/inputs.ts).
 *   2. fix(project, issues) → Edit[] — produced lazily, applied by runner.
 *
 * Rules whose fix is implicit in the load+save cycle (e.g. alignment cleanup
 * happens automatically inside resolveProject) set `fixViaSave: true` and
 * return no Edits — the runner saves anyway, persisting the in-place mutation.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { LayerName, LintInputs } from "./inputs.js";
import type { LiveRule } from "./rule-names.js";
import type { FindingTime } from "./finding-time.js";
import type { RulePayloads } from "./payloads.js";

export type Severity = "error" | "warn";

/**
 * Detection confidence — the load-bearing distinction in this engine, encoded
 * so the runner can *enforce* it rather than relying on convention:
 *
 *   - "assertion": deterministic. The defect is definitely present (a value
 *     that cannot be valid). Safe to act on — may auto-fix under `--fix`,
 *     unless the rule sets `autoFix: false` because its remediation is lossy
 *     (the real fix is upstream). Named plainly: `<subject>-<defect>`.
 *   - "suspicion": heuristic. The signal is "listen first" — it may be a
 *     deliberate edit (a carried pause, an intentional crosstalk mute). NEVER
 *     auto-fixed by `--fix`, even if a `fix()` exists. Named with a `suspect`
 *     marker: `<subject>-suspect-<defect>`.
 */
export type RuleClass = "assertion" | "suspicion";

type PayloadOf<K extends LiveRule> = undefined extends RulePayloads[K] ? { data?: RulePayloads[K] } : { data: RulePayloads[K] };

/** A rule's name with its payload. Narrowing on `rule` gives that rule's `data` (RulePayloads);
 *  a payload that can be absent (or a rule with none) is optional. */
type DataByRule = { [K in LiveRule]: { rule: K } & PayloadOf<K> };
export type IssueData<N extends LiveRule = LiveRule> = DataByRule[N];

/** One finding. `data` is the rule-specific payload preserved across check → fix. */
type IssueByRule = { [K in LiveRule]: DataByRule[K] & IssueCommon };
export type Issue<N extends LiveRule = LiveRule> = IssueByRule[N];

interface IssueCommon {
  severity: Severity;
  /** When it is, on the clock the rule reads (finding-time.ts). Absent when it is about a whole
   *  track, composition or document. */
  at?: FindingTime;
  /** What was found, without its time: print a finding with `findingText`. */
  message: string;
  location?: string;
  fixable: boolean;
}

/** The findings of one rule, typed as that rule's. */
export function issuesOf<I extends IssueData, N extends LiveRule>(issues: readonly I[], name: N): Extract<I, { rule: N }>[] {
  return issues.filter((i): i is Extract<I, { rule: N }> => i.rule === name);
}

export interface Rule<N extends LiveRule = LiveRule, L extends LayerName = LayerName, O extends LayerName = LayerName> {
  name: N;
  description: string;
  /** Detection confidence — gates auto-fix (see RuleClass). */
  class: RuleClass;
  /** For an `assertion` that has a `fix()`: set `false` when the remediation
   *  is lossy and must not run under `--fix` (the correct fix is upstream).
   *  Ignored for suspicions (never auto-fixed) and rules with no `fix()`. */
  autoFix?: boolean;
  /** The layers `check` cannot run without (lint/inputs.ts). When the caller has no way to
   *  supply one — no source audio for `tracks` or `mix` — the rule is not run and the runner
   *  reports it skipped. Omitted = the rule reads only the document. */
  needs?: readonly L[];
  /** Layers `check` reads when they are there and manages without when they are not. */
  wants?: readonly O[];
  /** Pure read of the inputs it declared. The document is the raw, unmodified one until
   *  something reads `project` (see lint/inputs.ts on why that order matters). */
  check(inp: LintInputs<L, O>): Issue<N>[];
  /** Produce Edits to fix the given issues. Receives the resolved project
   *  (post-clamp) so fixes can use up-to-date alignment data. */
  fix?(project: ResolvedProject, issues: Issue<N>[]): Edit[];
  /** The fix runs only when the rule is named (`lint --fix --rule <name>`); a plain fix-all
   *  reports the finding and leaves it. For a fix the owner has not signed off for every run. */
  fixOptIn?: boolean;
  /** Not run by the editor's live relint after every edit (fst-serve): too slow for that, and
   *  nothing there acts on it. `descript lint` still runs it. */
  cliOnly?: boolean;
  /** Which part of the document `check` reads, so a relint can reuse what it found while that
   *  part is unchanged (lint/reuse.ts). Omitted = all of it: the rule runs every time.
   *   - "sequences": no composition. Its findings are what it finds on the document with the
   *     compositions taken out (with the same layers and sources).
   *   - "per-composition": one composition at a time. Its findings are, in composition order,
   *     what it finds on the document holding only that composition, concatenated — so an
   *     edit to one composition re-runs it on that one alone.
   *  A wrong declaration shows stale rows, so declare only what the code plainly does;
   *  test/lint-reuse.test.ts checks every declaration against a full run. */
  docReads?: "sequences" | "per-composition";
  /** True if this rule's fix is applied implicitly by the load+save cycle
   *  (e.g. mutations during resolveProject). */
  fixViaSave?: boolean;
}

/** Declare a rule. The name and the declared layers are inferred from the literal, so `check`
 *  is typed to exactly the inputs the rule said it reads. */
export function defineRule<const N extends LiveRule, const L extends LayerName = never, const O extends LayerName = never>(
  rule: Rule<N, L, O>,
): Rule<N, L, O> {
  return rule;
}

/** Every layer a rule reads, required or not — what a caller must try to supply for it. */
export const layersOf = (rule: Rule): readonly LayerName[] => [...(rule.needs ?? []), ...(rule.wants ?? [])];
