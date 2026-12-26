/**
 * cut-rows.ts — one row per cut, carrying every reason it is on the list.
 *
 * Four rules look at a place where two pieces of sound meet, each for its own defect:
 *
 *   tau-cut-sound      the edge lands on a sound
 *   tau-suspect-seam   one speaker is loud on both sides, with no breath between (the edges can be clean)
 *   tau-run-on         one speaker ends a sentence and goes straight on with the next
 *   tau-tight-seam     two speakers' phrases touch in the sequence, and the cut catches the other's
 *
 * `/lint` answers with one row per finding: ids, dismissals, the log and what an edit cleared are all
 * said of a finding. The panel and `descript problems` list what `joinCuts` makes of those: findings at
 * one instant of the composition are one row, headed by the first in the order above, the rest in its
 * `also`. Nothing is added up: a reason keeps its own words, its own offers and its own identity, and an
 * offer is held to clear the reason that makes it.
 *
 * Pure, and imported by the browser client.
 */

import type { MoveEdgeOffer } from "../offer.js";
import type { LintRow } from "./routes.js";
import type { Tier } from "./tier.js";

const ORDER: readonly string[] = ["tau-cut-sound", "tau-suspect-seam", "tau-run-on", "tau-tight-seam"];
/** Is it about how a cut or a turn joins? */
export const isSeamRule = (rule: string): boolean => ORDER.includes(rule);

/** s — the instants two rules give for one cut agree to rounding; two cuts are at least a clip apart. */
const SAME_CUT_S = 0.005;
const URGENT: readonly Tier[] = ["fix", "check", "info"];

/** Every finding the row stands for, itself first. They came from one list, so they are of one type. */
export const reasons = <R extends LintRow>(r: R): R[] => [r, ...((r.also ?? []) as R[])];

/** `first` at the head of a row with the `rest`: as urgent as the most urgent of them, with all their questions. */
function headedBy<R extends LintRow>(first: R, rest: readonly R[]): R {
  if (!rest.length) return first;
  const all = [first, ...rest], questions = all.flatMap((r) => r.questions ?? []);
  return { ...first, also: rest, tier: URGENT.find((t) => all.some((r) => (r.tier ?? "check") === t)), ...(questions.length ? { questions } : {}) };
}

/** The list with the findings at one cut as one row. A dismissed finding joins dismissed ones only, and
 *  a resolved one is a record of its own. */
export function joinCuts<R extends LintRow>(rows: readonly R[]): R[] {
  const joins = (r: R): boolean => isSeamRule(r.rule) && !r.resolved && r.compTime != null;
  const cuts: R[][] = [];
  for (const r of rows.filter(joins).sort((a, b) => (a.compTime ?? 0) - (b.compTime ?? 0))) {
    const cut = cuts.filter((c) => !!c[0].ignored === !!r.ignored).at(-1);
    if (cut && (r.compTime ?? 0) - (cut[0].compTime ?? 0) <= SAME_CUT_S) cut.push(r);
    else cuts.push([r]);
  }
  const cutOf = new Map(cuts.flatMap((c) => c.map((r) => [r, c] as const)));
  const told = new Set<R[]>();
  return rows.flatMap((r) => {
    const cut = cutOf.get(r);
    if (!cut) return [r];
    if (told.has(cut)) return [];
    told.add(cut);
    const [first, ...rest] = [...cut].sort((a, b) => ORDER.indexOf(a.rule) - ORDER.indexOf(b.rule));
    return [headedBy(first, rest)];
  });
}

/** The row with this one of its findings at the head: the same cut, asked about by that finding. */
export function headed<R extends LintRow>(row: R, is: (r: R) => boolean): R | undefined {
  const all = reasons(row).map((r) => (r.also ? { ...r, also: undefined } : r));
  const first = all.find(is);
  return first && headedBy(first, all.filter((r) => r !== first));
}

/** The edge moves its findings offer, each with the finding it is of; the same move is there once. */
export function movesOf<R extends LintRow>(row: R): { of: R; move: MoveEdgeOffer }[] {
  const out: { of: R; move: MoveEdgeOffer }[] = [];
  for (const of of reasons(row)) {
    const move = of.moveEdge;
    if (move && !out.some((o) => o.move.tauId === move.tauId && o.move.edge === move.edge && Math.abs(o.move.toSrcTime - move.toSrcTime) < SAME_CUT_S)) out.push({ of, move });
  }
  return out;
}

/** Do two rules point at different moves? Which sounds right is heard, so nothing picks. (Both edges on a
 *  sound, each with its own move, is no choice: each move is for its own edge.) */
export const movesCompete = (row: LintRow): boolean => new Set(movesOf(row).map((m) => m.of.rule)).size > 1;
