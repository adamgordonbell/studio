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
 *   timing    every op is also held to the timing invariant (timing-check.ts): each kept track
 *             word plays the same audio at the same sequence time as before (plus the time a
 *             spread declares on its rows, on every track alike), and the words gone are the
 *             ones its rows name. A run that breaks it is taken back like a worse one, and the
 *             step names the first few words off (track, word, time, by how much).
 *
 * WORSE, precisely: a chain link that held now fails or cannot be checked; a link has more
 * places that differ; following the edit into the episode's files would be refused (`sync` or
 * `pull` would write nothing: the link cannot be brought back in step); the doc-only lint
 * reports more error-severity findings; or more words are left out of the text though nobody talks
 * over them (lib/left-out-words.ts). See `chainWorse` (lib/episode/chain-check.ts) and `checkWorse` here. Other lint
 * warnings are counted and reported but do not decide: a fix is expected to move them.
 */

import { advice, PROJECT } from "../command-line.js";
import type { ResolvedProject } from "../types.js";
import type { LiveRule } from "../lint/rule-names.js";
import type { Edit } from "../store/types.js";
import { newActionId, type ActionEntry } from "./resolved.js";
import { FIX_OPS, fixOp, rewritesStoredText, type FixOp } from "./fix-ops.js";
import { describeSelfCheck, selfCheckRun, stampRun, textPrints, type SelfCheck } from "./run-check.js";
import { undoRows } from "./undo-rows.js";
import { chainWorse, type Link } from "../episode/chain-check.js";
import { checkTiming, declaredShifts, describeTiming, type TimingCheck } from "./timing-check.js";

/** What the count is called in the table and in a refusal. */
const LEFT_OUT = "words left out of the text";

export interface CheckState {
  links: Link[];
  /** runs of words the tracks have, nobody talks over and the text lacks (lib/left-out-words.ts) */
  leftOut?: number;
  /** doc-only lint: findings, errors */
  lint: { total: number; errors: number; /** rules that did not look */ notRun?: readonly LiveRule[] };
  /** what following the edit into the episode's files would refuse (`descript sync` /
   *  `descript pull`, simulated: chain-check.ts `followFilesChecked`); empty when they would
   *  go through */
  follow?: string[];
}

/** How a document is judged. `evaluate(p, from)` judges `p` against the episode's files as
 *  they would be after following the edit `from` → `p` (chain-check.ts `followFiles`);
 *  `accept(from, p)` makes that follow the files' state for the next op. */
export interface Checker {
  evaluate(p: ResolvedProject, from?: ResolvedProject): CheckState | Promise<CheckState>;
  accept(from: ResolvedProject, to: ResolvedProject): void | Promise<void>;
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
  /** Ops that cannot run on this machine, each with the reason (the command's preflight: an op
   *  that needs the labels' Python environment when it is missing). Refused before anything
   *  runs; the rest still run. */
  unavailable?: Record<string, string>;
}

/** applied: kept · undone: made it worse, taken back · nothing: no change · refused: not run,
 *  or run and not kept for a reason other than "worse" (said in `why`) · failed: its undo did
 *  not give the document back, and the run stopped */
export type StepVerdict = "applied" | "undone" | "nothing" | "refused" | "failed";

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
  /** the timing invariant on the op's change (timing-check.ts) */
  timing?: TimingCheck;
}

export interface FixRunResult {
  project: ResolvedProject;
  steps: FixRunStep[];
  /** why the run stopped early, if it did */
  stopped?: string;
}

/** Ops in the table's order, and the ones refused before anything runs (unknown, not auto, or
 *  `unavailable` here). */
export function planFixRun(ops: string[], allowUnproven: string[] = [], unavailable: Record<string, string> = {}): { order: FixOp[]; refused: { op: string; why: string }[] } {
  const refused: { op: string; why: string }[] = [];
  for (const name of ops) {
    const op = fixOp(name);
    if (!op) refused.push({ op: name, why: `not a fix type (lib/fst/fix-ops.ts lists them: ${FIX_OPS.filter((o) => o.source === "edit").map((o) => o.name).join(", ")})` });
    else if (op.source !== "edit")
      refused.push({
        op: name,
        why: `a lint fix: run ${advice("lint", PROJECT, { flags: { fix: true, rule: name.replace(/^lint:/, "") } })} for it (${op.history === "none" ? "it records no History row, so it cannot be undone at all" : op.undoExact === "proven" ? `its rows are its own run: ${advice("revert", PROJECT, { flags: { op: name } })} undoes it` : "its rows are recorded under lint-fix, with every other rule's, so it cannot be undone by type"})`,
      });
    else if (rewritesStoredText(op)) refused.push({ op: name, why: `rewrites the stored sequence text (rebuild ${op.rebuild}): never in a run` });
    else if (!op.auto && !allowUnproven.includes(name)) {
      refused.push({ op: name, why: `not automatic: its undo is ${op.undoExact === "none" ? "impossible" : "not proven exact"}${op.undoExact === "unproven" ? `; pass --allow-unproven ${name} to run it anyway` : ""}` });
    } else if (unavailable[name]) refused.push({ op: name, why: unavailable[name] });
  }
  const asked = new Set(ops);
  const bad = new Set(refused.map((r) => r.op));
  return { order: FIX_OPS.filter((o) => asked.has(o.name) && !bad.has(o.name)), refused };
}

/** Is `after` worse than `before`: the chain (chainWorse), following it into the files would
 *  be refused, more lint errors, or more words left out of the text. Empty = not worse. */
export function checkWorse(before: CheckState, after: CheckState): string[] {
  const why = chainWorse(before.links, after.links);
  for (const r of after.follow ?? []) why.push(`a link could not be brought back in step: ${r}`);
  if (after.lint.errors > before.lint.errors) why.push(`lint errors: ${before.lint.errors} → ${after.lint.errors}`);
  const [b, a] = [before.leftOut ?? 0, after.leftOut ?? 0];
  if (a > b) why.push(`${LEFT_OUT}: ${b} → ${a}`);
  return why;
}

const fullRebuild = (edits: Edit[] | undefined): boolean => (edits ?? []).some((e) => e.type === "rebuildSequenceAlignment" && (e.full || e.spans?.length));

export async function runFixes(start: ResolvedProject, opts: FixRunOptions): Promise<FixRunResult> {
  const { order, refused } = planFixRun(opts.ops, opts.allowUnproven, opts.unavailable);
  const steps: FixRunStep[] = refused.map((r) => ({ op: r.op, verdict: "refused", rows: 0, why: r.why }));
  let cur = start;
  let before = await opts.checker.evaluate(cur);
  for (const op of order) {
    const unproven = op.undoExact !== "proven";
    const step: FixRunStep = { op: op.name, verdict: "nothing", rows: 0, before, ...(unproven ? { unproven } : {}) };
    steps.push(step);
    const r = await opts.apply(op, cur);
    if (fullRebuild(r.edits)) {
      Object.assign(step, { verdict: "refused", why: "its batch re-merges the sequence beyond its own spans: refused mid-run" });
      continue;
    }
    if (r.rows.length === 0) {
      const changed = JSON.stringify(textPrints(r.project)) !== JSON.stringify(textPrints(cur));
      Object.assign(step, changed ? { verdict: "refused", why: "changed the document but recorded nothing to undo it with: not kept" } : { verdict: "nothing" });
      continue;
    }
    const runId = newActionId();
    const rows = stampRun(r.rows, cur, runId);
    step.rows = rows.length;
    const after = await opts.checker.evaluate(r.project, cur);
    step.after = after;
    step.timing = checkTiming(cur, r.project, { rows, shifts: op.shiftsTime ? declaredShifts(cur, rows) : [] });
    const worse = [...checkWorse(before, after), ...(step.timing.ok ? [] : [describeTiming(step.timing)])];
    if (worse.length === 0) {
      const next = opts.commit ? await opts.commit(op, r.project, rows) : r.project;
      await opts.checker.accept(cur, r.project);
      cur = next;
      before = after;
      step.verdict = "applied";
      continue;
    }
    // Worse: take the run back with the revert engine, and check that it did.
    step.why = worse.join("; ");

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
    step.after = await opts.checker.evaluate(u.project, cur);
  }
  return { project: cur, steps };
}

// ─── the report ──────────────────────────────────────────────────────────────

/** Exit codes of `descript fix-run`: 0 every op asked for was kept (or had nothing to do);
 *  3 some op was undone (it made the episode worse) or refused; 1 the run stopped (an undo
 *  failed); 2 a usage error. */
export const FIX_RUN_EXIT = { kept: 0, stopped: 2, usage: 2, notAllKept: 3 } as const;

export function fixRunExitCode(res: Pick<FixRunResult, "steps" | "stopped">): number {
  if (res.stopped || res.steps.some((s) => s.verdict === "failed")) return FIX_RUN_EXIT.stopped;
  if (res.steps.some((s) => s.verdict === "undone" || s.verdict === "refused")) return FIX_RUN_EXIT.notAllKept;
  return FIX_RUN_EXIT.kept;
}

const linkLine = (s: CheckState | undefined): string =>
  s ? `${s.links.filter((l) => l.verdict === "fail").length} failing${s.links.some((l) => l.failing) ? ` (${s.links.reduce((n, l) => n + l.failing, 0)} places)` : ""}` : "-";
const arrow = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? "-" : a === b ? `${a}` : `${a} → ${b}`);

/** The run's table: one line per op, then what each verdict rests on. */
export function fixRunTable(steps: FixRunStep[]): string[] {
  const head = ["op".padEnd(20), "verdict".padEnd(8), "rows".padStart(5), "  chain before".padEnd(24), "chain after".padEnd(22), "follow".padEnd(9), "timing".padEnd(9), "lint errors".padEnd(12), LEFT_OUT];
  const out = [head.join(" ")];
  const pad = "".padEnd(20);
  for (const s of steps) {
    const follow = !s.after ? "-" : s.after.follow?.length ? "REFUSED" : "ok";
    const timing = !s.timing ? "-" : s.timing.ok ? "ok" : `${s.timing.violations.length} off`;
    out.push(
      [s.op.padEnd(20), s.verdict.padEnd(8), String(s.rows).padStart(5), `  ${linkLine(s.before)}`.padEnd(24), linkLine(s.after).padEnd(22), follow.padEnd(9), timing.padEnd(9), arrow(s.before?.lint.errors, s.after?.lint.errors).padEnd(12), arrow(s.before?.leftOut, s.after?.leftOut).padEnd(LEFT_OUT.length)].join(" "),
    );
    if (s.unproven && s.verdict !== "refused") out.push(`${pad} undo NOT guaranteed exact (run with --allow-unproven)`);
    if (s.why) out.push(`${pad} ${s.verdict === "undone" || s.verdict === "failed" ? "made it worse: " : s.verdict === "refused" ? "refused: " : ""}${s.why}`);
    for (const r of s.verdict === "undone" ? [] : (s.after?.follow ?? [])) out.push(`${pad} follow: ${r}`);
    if (s.selfCheck) out.push(`${pad} ${describeSelfCheck(s.selfCheck).split("\n").join(`\n${pad} `)}`);
  }
  const notRun = steps.flatMap((s) => s.before?.lint.notRun ?? []);
  if (notRun.length) out.push(`lint: not run here, so not known to be clean: ${[...new Set(notRun)].join(", ")}`);
  return out;
}
