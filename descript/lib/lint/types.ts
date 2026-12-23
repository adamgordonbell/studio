/**
 * lint/types.ts — Shared types for the lint framework.
 *
 * A rule only finds: `check` is a pure read of the raw document and the layers it declared
 * (lint/inputs.ts). What to do about a finding is not the rule's. A repair nobody needs to choose is in
 * lint/repairs.ts; the edits a row offers, one of which someone picks, are fst/row-offer.ts; leaving it as
 * it is, is fst/ignores.ts. Whether an edit worked is asked of the lint again.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { LayerName, LintInputs } from "./inputs.js";
import type { LiveRule } from "./rule-names.js";
import type { FindingTime } from "./finding-time.js";
import type { Subject } from "./subject.js";
import type { RulePayloads } from "./payloads.js";

export type Severity = "error" | "warn";

type PayloadOf<K extends LiveRule> = undefined extends RulePayloads[K] ? { data?: RulePayloads[K] } : { data: RulePayloads[K] };

/** A rule's name with its payload. Narrowing on `rule` gives that rule's `data` (RulePayloads);
 *  a payload that can be absent (or a rule with none) is optional. */
type DataByRule = { [K in LiveRule]: { rule: K } & PayloadOf<K> };
export type IssueData<N extends LiveRule = LiveRule> = DataByRule[N];

/** One finding. `data` is the rule-specific payload. */
type IssueByRule = { [K in LiveRule]: DataByRule[K] & IssueCommon };
export type Issue<N extends LiveRule = LiveRule> = IssueByRule[N];

interface IssueCommon {
  severity: Severity;
  /** When it is, on the clock the rule reads (finding-time.ts). Absent when it is about a whole
   *  track, composition or document. */
  at?: FindingTime;
  /** What was found, without its time: print a finding with `findingText`. */
  message: string;
  subject: Subject;
  /** Which of its rule's findings on that subject, where there can be several and none has a span: the
   *  words or the kind meant, never a count. With the subject it is what the finding is known by. */
  which?: string;
  /** Its rule's repair (lint/repairs.ts) mends this one. */
  fixable: boolean;
}

/** The findings of one rule, typed as that rule's. */
export function issuesOf<I extends IssueData, N extends LiveRule>(issues: readonly I[], name: N): Extract<I, { rule: N }>[] {
  return issues.filter((i): i is Extract<I, { rule: N }> => i.rule === name);
}

export interface Rule<N extends LiveRule = LiveRule, L extends LayerName = LayerName, O extends LayerName = LayerName> {
  name: N;
  description: string;
  /** The layers `check` cannot run without (lint/inputs.ts). When the caller has no way to
   *  supply one — no source audio for `tracks` or `mix` — the rule is not run and the runner
   *  reports it skipped. Omitted = the rule reads only the document. */
  needs?: readonly L[];
  /** Layers `check` reads when they are there and manages without when they are not. */
  wants?: readonly O[];
  /** Pure read of the inputs it declared. The document is the raw, unmodified one until
   *  something reads `project` (see lint/inputs.ts on why that order matters). */
  check(inp: LintInputs<L, O>): Issue<N>[];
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
}

/** The edits that mend findings of one rule with nothing to choose: they put back what the document has to
 *  keep, and change nothing else (test/lint-repair-law.test.ts). */
export interface Repair<N extends LiveRule = LiveRule> {
  /** What it works on: one composition, or what they all share (ids, tracks, the sequence's stored text). */
  on: "composition" | "project";
  /** Runs only when the rule is named (`lint --fix --rule <name>`): the owner has not signed it off for
   *  every run. */
  optIn?: true;
  /** Run it with `repairEdits` (lint/repairs.ts), which hands it the fixable ones and drops an edit asked for twice. */
  edits(project: ResolvedProject, issues: readonly Issue<N>[]): Edit[];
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
