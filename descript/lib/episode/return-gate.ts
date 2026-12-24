/**
 * lib/episode/return-gate.ts — the check on coming back from Descript: is the stored sequence
 * text still our roll-up of the tracks, and if not, who changed it?
 *
 * The stored text must be our roll-up (docs/document-format.md "Paragraph breaks"). Two things
 * break that. A track edit made in the Descript app re-rolls the whole sequence text by the
 * app's rule: expected, and put right automatically. Anything else (one of our own tools
 * writing text the roll-up would not) is a regression: the gate stops and says where.
 *
 *   stored text vs our roll-up     the commit log since our last commit        action
 *   equal                          anything                                     proceed, silently
 *   differs                        an app/server commit touched tracks/sequence reset: words then breaks,
 *                                                                               as History rows (exact undo)
 *   differs                        none, but the text is under an older rule    notice: name adopt-rollup
 *   differs                        none since ours, but one before it (after    stop: cannot tell the app's
 *                                  the last time the text was made ours)        text carried along from a bug
 *   differs                        none at all                                  ALARM: a regression in our tools
 *   differs                        unreadable / unknown                         stop: do not guess
 *
 * Cheap path: with no app or server commit on the tracks or sequence since our last commit and
 * the text under the current rule, the roll-up is not compared at all (`needsComparison`),
 * unless asked for (`--full`).
 *
 * `decideReturnGate` is pure over (comparison, log state) and holds the table. The comparison
 * (`compareWithRollup`) and the reset (`returnGateReset`) are the word and separator resets
 * (lib/sequence-words.ts, lib/sequence-breaks.ts), so the reset is exactly what
 * `descript edit reset-sequence-words,reset-sequence-breaks` does, with the same rows.
 *
 * Callers: the editor server on load and reload (cli/fst-serve.ts), every CLI command that
 * applies changes before it starts (cli/return-gate.ts), and `descript check`.
 */

import { advice, PROJECT } from "../command-line.js";
import type { ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { resolveProject, sequenceLabel } from "../doc-helpers.js";
import { withinSequence } from "../sequence-scope.js";
import { computeResetWordEdits } from "../sequence-words.js";
import { computeResetBreakEdits, sequenceBreakChanges } from "../sequence-breaks.js";
import { ROLLUP_VERSION } from "../resolve-formatted-words.js";
import { RETURN_GATE_OP, type ReturnLogState } from "./rollup-version.js";
import { manualEntriesForEdits } from "../fst/record-edit.js";
import { stampRun } from "../fst/run-check.js";
import type { ActionEntry } from "../fst/resolved.js";
import { formatTime } from "../utils.js";

/** One place the stored words differ from ours. */
export interface DifferingPlace {
  /** sequence seconds */
  at: number;
  stored: string;
  ours: string;
}

/** One sequence's stored text against our roll-up. */
export interface RollupComparison {
  sequence: string;
  equal: boolean;
  /** stretches of words that differ (lib/sequence-words.ts) */
  stretches: number;
  /** separators that differ, on the words both texts have side by side */
  separators: number;
  /** the first few differing word stretches (or, when no word differs, separators) */
  places: DifferingPlace[];
  /** the comparison could not be made (the stored text is not its words rendered, …) */
  error?: string;
}

const PLACES = 5;

const said = (ws: { formatted: string }[]) => (ws.length ? ws.map((w) => w.formatted).join(" ") : "(nothing)");

/** Every sequence with tracks, its stored text against our roll-up (words, then separators). */
export function compareWithRollup(project: ResolvedProject): RollupComparison[] {
  return project.sequences.filter((s) => s.tracks.length > 0).map((seq) => {
    const sequence = sequenceLabel(seq);
    try {
      // each sequence on its own: a twin over the same recordings is not there to match by name
      const { edits, stats } = computeResetWordEdits(withinSequence(project, seq.mediaRef.id), { sequenceName: sequence });
      const stretches = edits[0]?.stretches ?? [];
      const places = stretches.slice(0, PLACES).map((st) => ({
        at: Math.min(...[...st.from, ...st.to].map((e) => e.align.startTime)),
        stored: said(st.from),
        ours: said(st.to),
      }));
      const seps = sequenceBreakChanges(seq).changes;
      // with no word stretch to show, the first few separators that differ
      if (places.length === 0) {
        const bare = (k: string) => k.split("|")[0];
        const show = (t: string) => JSON.stringify(t);
        for (const c of seps.slice(0, PLACES)) places.push({ at: c.seqStart, stored: `${bare(c.at)}${show(c.from)}${bare(c.next)}`, ours: `${bare(c.at)}${show(c.to)}${bare(c.next)}` });
      }
      return { sequence, equal: stats.stretches === 0 && seps.length === 0, stretches: stats.stretches, separators: seps.length, places };
    } catch (e) {
      return { sequence, equal: false, stretches: 0, separators: 0, places: [], error: (e as Error).message };
    }
  });
}

/** Can the comparison be skipped? Only when nothing but our own commits changed the tracks or
 *  the sequence since our last commit and the text is under the current rule. */
export function needsComparison(log: ReturnLogState | "unreadable", opts: { full?: boolean; current?: number } = {}): boolean {
  if (opts.full || log === "unreadable") return true;
  return !(log.appTouchedSinceOurLast === "no" && log.rollupVersion >= (opts.current ?? ROLLUP_VERSION));
}

export type GateAction = "proceed" | "reset" | "notice" | "stop" | "alarm";

export interface GateVerdict {
  action: GateAction;
  /** may the operation go on (after the reset, for "reset")? */
  proceed: boolean;
  /** what to print: empty for a silent proceed */
  message: string;
}

/** The differences, for a report: per sequence, counts and the first few stretches. */
export function describeDifferences(cmp: RollupComparison[]): string {
  return cmp.filter((c) => !c.equal).map((c) => {
    if (c.error) return `"${c.sequence}": cannot compare (${c.error})`;
    const head = `"${c.sequence}": ${c.stretches} word stretch${c.stretches === 1 ? "" : "es"} and ${c.separators} separator${c.separators === 1 ? "" : "s"} differ from our roll-up`;
    const places = c.places.map((p) => `   ${formatTime(p.at)}  stored: ${p.stored}  |  ours: ${p.ours}`);
    return [head, ...places].join("\n");
  }).join("\n");
}

const RESET_CMD = advice("edit", "reset-sequence-words,reset-sequence-breaks", { more: [PROJECT] });

/** The gate's table (see the header). `cmp` is "skipped" on the cheap path. */
export function decideReturnGate(cmp: RollupComparison[] | "skipped", log: ReturnLogState | "unreadable", current: number = ROLLUP_VERSION): GateVerdict {
  if (cmp === "skipped" || cmp.every((c) => c.equal)) return { action: "proceed", proceed: true, message: "" };
  const where = describeDifferences(cmp);
  if (cmp.some((c) => c.error)) {
    return { action: "stop", proceed: false, message: `Return gate: STOP. The stored sequence text could not be compared with our roll-up:\n${where}` };
  }
  if (log === "unreadable" || log.appTouchedSinceOurLast === "unknown") {
    return { action: "stop", proceed: false, message: `Return gate: STOP. The stored sequence text differs from our roll-up, and the commit log cannot say who changed it (unreadable, or a commit with no author on the tracks). Not guessing:\n${where}` };
  }
  const n = cmp.reduce((a, c) => a + c.stretches, 0), m = cmp.reduce((a, c) => a + c.separators, 0);
  if (log.appTouchedSinceOurLast === "yes") {
    return { action: "reset", proceed: true, message: `Return gate: the Descript app (or the server) changed the tracks or the sequence since our last commit and re-rolled the text by its rule (${n} word stretch${n === 1 ? "" : "es"}, ${m} separator${m === 1 ? "" : "s"}); reset to ours, words then breaks, as History rows (exact undo).` };
  }
  if (log.rollupVersion < current) {
    return { action: "notice", proceed: true, message: `Return gate: the sequence text was written under roll-up rule ${log.rollupVersion} (current: ${current}), and no app commit since explains the rest: not an alarm. ${advice("edit", "adopt-rollup", { more: [PROJECT] })} moves it to the current rule (an undo barrier; not done automatically).` };
  }
  if (log.appTouchedTracksOrSequenceSince !== "no") {
    const why = log.appTouchedTracksOrSequenceSince === "yes"
      ? "an app or server commit changed the tracks or the sequence BEFORE our last commit (after the text was last made ours): our later commits may have carried the app's text along, or one of our tools changed it"
      : "whether the app changed the tracks before our last commit cannot be told from the log";
    return { action: "stop", proceed: false, message: `Return gate: STOP. The stored sequence text differs from our roll-up; ${why}. Not guessing. Check the places below, then ${RESET_CMD} (or pass --no-return-gate):\n${where}` };
  }
  return { action: "alarm", proceed: false, message: `Return gate: ALARM. The stored sequence text differs from our roll-up and nothing but our own tools has written to the project since the text was last ours: a regression or bug in our tools. Refusing to go on.\n${where}` };
}

/** One step of the reset: the op it records as, the project before it, and its edits. */
export interface ResetStep {
  op: "reset-sequence-words" | "reset-sequence-breaks";
  pre: ResolvedProject;
  edits: Edit[];
}

/** The gate's reset: per differing sequence, words then breaks. Returns the steps (each its own
 *  History row, recorded against `pre`) and the project after them. */
export function returnGateReset(project: ResolvedProject, cmp: RollupComparison[]): { steps: ResetStep[]; project: ResolvedProject } {
  const steps: ResetStep[] = [];
  let p = project;
  for (const c of cmp) {
    if (c.equal || c.error) continue;
    // within the one sequence: its twins (lib/sequence-twins.ts) are left out, then put back
    const seq = p.sequences.find((s) => sequenceLabel(s) === c.sequence);
    let q = seq ? withinSequence(p, seq.mediaRef.id) : p;
    const w = computeResetWordEdits(q, { sequenceName: c.sequence });
    if (w.edits.length) {
      steps.push({ op: "reset-sequence-words", pre: q, edits: w.edits });
      q = applyEdits(q, w.edits, { share: true });
    }
    const b = computeResetBreakEdits(q, { sequenceName: c.sequence });
    if (b.edits.length) {
      steps.push({ op: "reset-sequence-breaks", pre: q, edits: b.edits });
      q = applyEdits(q, b.edits, { share: true });
    }
    p = q.scope ? resolveProject(q.doc) : q;
  }
  return { steps, project: p };
}

/** The whole gate on a loaded project, without any I/O: compare (unless the cheap path skips
 *  it), decide, and for a reset, the reset's steps and the project after them. */
export function returnGateOn(
  project: ResolvedProject,
  log: ReturnLogState | "unreadable",
  opts: { full?: boolean; current?: number } = {},
): { verdict: GateVerdict; comparison: RollupComparison[] | "skipped"; reset?: { steps: ResetStep[]; project: ResolvedProject } } {
  const comparison = needsComparison(log, opts) ? compareWithRollup(project) : "skipped";
  const verdict = decideReturnGate(comparison, log, opts.current);
  if (verdict.action !== "reset" || comparison === "skipped") return { verdict, comparison };
  return { verdict, comparison, reset: returnGateReset(project, comparison) };
}

/** The reset's History rows: one run per step, each against the project as it stood before
 *  it, as `descript edit reset-sequence-words,reset-sequence-breaks` records them. */
export function returnGateRows(steps: ResetStep[]): ActionEntry[] {
  return steps.flatMap((s) => stampRun(manualEntriesForEdits(s.pre, s.edits, { op: s.op }), s.pre));
}

/** The commit note's ops for the reset: its steps, then the gate's own word (which the reader
 *  takes as "the text is ours again from here"). */
export const returnGateNoteOps = (steps: ResetStep[]): string[] => [...new Set(steps.map((s) => s.op)), RETURN_GATE_OP];
