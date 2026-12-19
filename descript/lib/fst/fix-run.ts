/**
 * fst/fix-run.ts — an automatic fix run: apply fix types one after another, each as its own
 * run in the action log, and take back at once any that leaves the episode worse.
 *
 * The engine of `descript fix-run` (cli/fix-run.ts), without the network: the command hands in
 * how to apply one op (the `edit` ops), how to judge a document (the chain check and lint
 * counts), and, with --apply, how to save; tests hand in fixture versions of the same.
 *
 *   order     the table's order (lib/fst/fix-ops.ts), whatever order the ops were asked in
 *   allowed   an op whose row is `auto` (undo proven exact); another only when named in
 *             `allowUnproven`, and the step says its undo is not guaranteed. An op that
 *             rewrites the stored sequence text (rebuild spans/full) is never run: an earlier
 *             run's undo would not be exact past it, and a run's own ops are the earlier runs.
 *   per op    apply in memory → record its rows as one run, stamped with the text before it
 *             (run-check.ts) → judge. Not worse: keep it (save, with --apply) and go on from
 *             there. Worse: undo the run with the revert engine (undo-rows.ts), check that the
 *             undo gave the text back (the self-check), report it, and go on from the
 *             document as it was before the op. Nothing of an undone op is saved: the undo is
 *             computed and checked, and the document it gives back is the one already saved.
 *   stop      when an undo is refused or the self-check fails: the revert engine did not give
 *             this op's change back, so nothing after it should lean on it either.
 *
 * WORSE, precisely: a chain link that held now fails or cannot be checked; a link has more
 * places that differ; or the doc-only lint reports more error-severity findings
 * (lib/episode/chain-check.ts `chainWorse`, and `checkWorse` here). Lint warnings are counted
 * and reported but do not decide: a fix is expected to move them.
 */

import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { ActionEntry } from "./resolved.js";
import { FIX_OPS, fixOp, rewritesStoredText, type FixOp } from "./fix-ops.js";
import { selfCheckRun, stampRun, textPrints, type SelfCheck } from "./run-check.js";
import { undoRows } from "./undo-rows.js";
import { chainWorse, type Link } from "../episode/chain-check.js";

export interface CheckState {
  links: Link[];
  lint: { total: number; errors: number };
}

/** How a document is judged. `evaluate(p, from)` judges `p` against the episode's files as
 *  they would be after following the edit `from` → `p` (chain-check.ts `followFiles`);
 *  `accept(from, p)` makes that follow the files' state for the next op. */
export interface Checker {
  evaluate(p: ResolvedProject, from?: ResolvedProject): CheckState;
  accept(from: ResolvedProject, to: ResolvedProject): void;
}

export interface AppliedOp {
  project: ResolvedProject;
  /** the rows to record (not yet stamped) */
  rows: ActionEntry[];
  /** the batch applied, when the op hands one back (to refuse a full rebuild) */
  edits?: Edit[];
}

export interface FixRunOptions {
  ops: string[];
  allowUnproven?: string[];
  apply: (op: FixOp, project: ResolvedProject) => Promise<AppliedOp>;
  checker: Checker;
  /** --apply: save the kept op's document and record its rows; returns the project to go on
   *  from (the command reloads it). Absent in a dry run. */
  commit?: (op: FixOp, project: ResolvedProject, rows: ActionEntry[]) => Promise<ResolvedProject>;
}

export type StepVerdict = "applied" | "undone" | "nothing" | "skipped" | "failed";

export interface FixRunStep {
  op: string;
  verdict: StepVerdict;
  rows: number;
  why?: string;
  before?: CheckState;
  after?: CheckState;
  /** the undo's self-check (verdict undone or failed) */
  selfCheck?: SelfCheck;
  /** the document the undo gave back (verdict undone): equal to the one before the op */
  undone?: ResolvedProject;
  /** run with --allow-unproven: its undo is not guaranteed */
  unproven?: boolean;
}

export interface FixRunResult {
  project: ResolvedProject;
  steps: FixRunStep[];
  /** why the run stopped early, if it did */
  stopped?: string;
}

/** Ops in the table's order, and the ones refused before anything runs (unknown, not auto). */
export function planFixRun(ops: string[], allowUnproven: string[] = []): { order: FixOp[]; refused: { op: string; why: string }[] } {
  const refused: { op: string; why: string }[] = [];
  for (const name of ops) {
    const op = fixOp(name);
    if (!op) refused.push({ op: name, why: `not a fix type (lib/fst/fix-ops.ts lists them: ${FIX_OPS.filter((o) => o.source === "edit").map((o) => o.name).join(", ")})` });
    else if (op.source !== "edit") refused.push({ op: name, why: "a lint fix: run `descript lint --fix --rule` for it (its rows are recorded as lint-fix, so it cannot be undone by type)" });
    else if (rewritesStoredText(op)) refused.push({ op: name, why: `rewrites the stored sequence text (rebuild ${op.rebuild}): never in a run` });
    else if (!op.auto && !allowUnproven.includes(name)) {
      refused.push({ op: name, why: `not automatic: its undo is ${op.undoExact === "none" ? "impossible" : "not proven exact"}${op.undoExact === "unproven" ? `; pass --allow-unproven ${name} to run it anyway` : ""}` });
    }
  }
  const asked = new Set(ops);
  const bad = new Set(refused.map((r) => r.op));
  return { order: FIX_OPS.filter((o) => asked.has(o.name) && !bad.has(o.name)), refused };
}

/** Is `after` worse than `before`: the chain (chainWorse) or more lint errors. Empty = not worse. */
export function checkWorse(before: CheckState, after: CheckState): string[] {
  const why = chainWorse(before.links, after.links);
  if (after.lint.errors > before.lint.errors) why.push(`lint errors: ${before.lint.errors} → ${after.lint.errors}`);
  return why;
}

const fullRebuild = (edits: Edit[] | undefined): boolean => (edits ?? []).some((e) => e.type === "rebuildSequenceAlignment" && (e.full || e.spans?.length));

export async function runFixes(start: ResolvedProject, opts: FixRunOptions): Promise<FixRunResult> {
  const { order, refused } = planFixRun(opts.ops, opts.allowUnproven);
  const steps: FixRunStep[] = refused.map((r) => ({ op: r.op, verdict: "skipped", rows: 0, why: r.why }));
  let cur = start;
  let before = opts.checker.evaluate(cur);
  for (const op of order) {
    const unproven = op.undoExact !== "proven";
    const step: FixRunStep = { op: op.name, verdict: "nothing", rows: 0, before, ...(unproven ? { unproven } : {}) };
    steps.push(step);
    const r = await opts.apply(op, cur);
    if (fullRebuild(r.edits)) {
      Object.assign(step, { verdict: "skipped", why: "its batch re-merges the sequence beyond its own spans: refused mid-run" });
      continue;
    }
    if (r.rows.length === 0) {
      const changed = JSON.stringify(textPrints(r.project)) !== JSON.stringify(textPrints(cur));
      Object.assign(step, changed ? { verdict: "skipped", why: "changed the document but recorded nothing to undo it with" } : { verdict: "nothing" });
      continue;
    }
    const rows = stampRun(r.rows, cur);
    step.rows = rows.length;
    const after = opts.checker.evaluate(r.project, cur);
    step.after = after;
    const worse = checkWorse(before, after);
    if (worse.length === 0) {
      const next = opts.commit ? await opts.commit(op, r.project, rows) : r.project;
      opts.checker.accept(cur, r.project);
      cur = next;
      before = after;
      step.verdict = "applied";
      continue;
    }
    // Worse: take the run back with the revert engine, and check that it did.
    step.why = worse.join("; ");
    const runId = rows[0].runStamp!.id;
    const u = undoRows(r.project, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    if (u.refused.length) {
      Object.assign(step, { verdict: "failed", why: `${step.why}; the undo refused ${u.refused.length} row(s): ${u.refused[0].why}` });
      return { project: cur, steps, stopped: `${op.name}: its undo was refused` };
    }
    step.selfCheck = selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], runId);
    step.undone = u.project;
    if (step.selfCheck.status !== "ok") {
      step.verdict = "failed";
      return { project: cur, steps, stopped: `${op.name}: the undo did not give the text back` };
    }
    step.verdict = "undone";
    step.after = opts.checker.evaluate(u.project, cur);
  }
  return { project: cur, steps };
}
