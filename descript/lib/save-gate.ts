/**
 * save-gate.ts — is this document one that may be saved over the one it was made from?
 *
 *   in      the document an edit left, and the one the project had before it
 *   out     each problem that stops the save: the rule, the object, a sentence, and when it stops one
 *   owns    what every caller that saves asks: the command line (lib/store/project-store.ts), a new
 *           sequence (cli/create-project.ts) and the editor (cli/fst-save-checker.ts)
 *   not     the rules (lib/lint), the app's check (lib/app-validate.ts), or mending (lib/mend.ts)
 */
import { appProblems } from "./app-validate.js";
import { findingText } from "./lint/finding-time.js";
import { policyOf, runRule, saveGateNoNewRules, saveGateRules, type GateRule, type Issue, type Rule, type SavePolicy } from "./lint/index.js";
import { subjectKey, type Subject } from "./lint/subject.js";
import { notBefore, type ProblemId } from "./no-new.js";
import type { DescriptDocument } from "./types.js";
import { validateDocumentDeep } from "./validate-project-lib.js";

export interface SaveProblem extends ProblemId {
  /** a rule of the lint; "structure"; or "app", the app's own check of a document */
  by: GateRule | "structure" | "app";
  /** the object it is about: a clip, a scene, a sequence, or the id that several things have */
  id?: string;
  /** the same as a finding's, for a rule's */
  subject?: Subject;
  message: string;
  policy: SavePolicy;
  /** the key the app's check has for the same problem */
  app?: string;
}

/** One that stops this save. `old`: the project had it before, and it stops every save until it is mended. */
export interface Refusal extends SaveProblem {
  old?: true;
}

export interface SaveGateOptions {
  /** A problem refused even when old stops no save here when the project had it. They are refused because
   *  most edits name their clip by id, and a doubled id sends the edit to the wrong copy. For an edit
   *  that names no clip by id, or that repairs those ids. */
  oldFindingsOk?: boolean;
}

/** A finding of the gate as its problem. */
export function problemOf(issue: Issue<GateRule>): SaveProblem {
  const { rule, subject, which, data } = issue;
  const app = subject.is === "id" ? `shared id:${subject.id}` : rule === "tau-text-drift" && subject.is === "clip" ? `text:${subject.id}` : undefined;
  return {
    by: rule,
    key: `${rule}:${subjectKey(subject)}${which ? `:${which}` : ""}`,
    ...("occurrences" in data && typeof data.occurrences === "number" ? { count: data.occurrences } : {}),
    ...(subject.is === "document" ? {} : { id: subject.id }),
    subject,
    message: findingText(issue),
    policy: policyOf(issue),
    ...(app === undefined ? {} : { app }),
  };
}

const found = (doc: DescriptDocument, rules: readonly Rule<GateRule>[]): SaveProblem[] => rules.flatMap((r) => runRule(r, doc)).map(problemOf);

/** What the gate's lint rules find, whatever it would do about it: the ones refused even when old first. */
export const ruleProblems = (doc: DescriptDocument): SaveProblem[] => found(doc, [...saveGateRules, ...saveGateNoNewRules]);

/** Everything the gate looks at, in the order it is said: structure, the lint rules, the app's check. */
export function saveProblems(doc: DescriptDocument): SaveProblem[] {
  return [
    ...validateDocumentDeep(doc).problems.map(({ key, message }): SaveProblem => ({ by: "structure", key, id: key.slice(key.indexOf(":") + 1), message, policy: "new" })),
    ...withApp(doc),
  ];
}
const withApp = (doc: DescriptDocument): SaveProblem[] => [
  ...ruleProblems(doc),
  ...appProblems(doc).map(({ key, id, message }): SaveProblem => ({ by: "app", key, id, message, policy: "new" })),
];

/** Those of `now` that stop a save, when the project had `had` before it; `had` undefined: held to all of
 *  them. What a rule and the app's check both find is said once, by the rule. */
export function refusedOf(now: readonly SaveProblem[], had: readonly SaveProblem[] | undefined, { oldFindingsOk = false }: SaveGateOptions = {}): Refusal[] {
  const beyond = (is: (p: SaveProblem) => boolean): SaveProblem[] => notBefore(now.filter(is), (had ?? []).filter(is), (p) => p);
  const byRule = (policy: SavePolicy) => (p: SaveProblem) => p.by !== "structure" && p.by !== "app" && p.policy === policy;
  const made = beyond(byRule("always"));
  const always = now.filter(byRule("always")).flatMap((p): Refusal[] => (made.includes(p) ? [p] : oldFindingsOk ? [] : [{ ...p, old: true }]));
  const rules = [...always, ...beyond(byRule("new"))];
  const said = new Set(rules.map((p) => p.app));
  return [...beyond((p) => p.by === "structure"), ...rules, ...beyond((p) => p.by === "app").filter((p) => !said.has(p.key))];
}

/** The save gate: why `edited` must not be written over `original`; empty when it may. */
export const saveGate = (original: DescriptDocument, edited: DescriptDocument, opts?: SaveGateOptions): Refusal[] =>
  refusedOf(saveProblems(edited), saveProblems(original), opts);

/** A problem as the command line prints it: who says it, then what. */
export const problemLine = ({ by, message }: SaveProblem): string => (by === "structure" ? message : `${by === "app" ? "app would reject" : by}: ${message}`);

/** The gate's rules and the app's check, without the structure, a line each. No `baseline`: held to all. */
export const lintForSave = (doc: DescriptDocument, baseline?: DescriptDocument, opts?: SaveGateOptions): string[] =>
  refusedOf(withApp(doc), baseline && withApp(baseline), opts).map(problemLine);
