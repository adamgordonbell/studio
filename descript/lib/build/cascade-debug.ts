/**
 * cascade-debug.ts — the `--cascade-debug` summary: what each step of the cascade is worth.
 *
 * In: every line's trace and the steps they ran through. Out: printed text. Changes nothing.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, MatchResult } from "../types.js";
import { formatTime } from "../utils.js";
import type { LocateOneTrace, Step } from "./match-cascade.js";

/** One line's run through every step. */
export interface CascadeTrace {
  trace: LocateOneTrace;
  speaker: string;
  preview: string;
  /** The words it was searched in, so a disagreement can show what each step picked. */
  alignment: AlignmentWord<RefT>[];
}

/**
 * Print a counterfactual analysis of the cascade across all matched segments.
 *
 * For each Step:
 *   - Won:    first-wins under current cascade order
 *   - Could:  Strategy returned a match passing acceptIf (regardless of who won)
 *   - Unique: won AND no other Step would have accepted (load-bearing)
 *   - NoScope: Step skipped because its Scope was unavailable / empty
 *
 * Plus a "deletion impact" section: for each Step's wins, where they would fall
 * if that Step were removed from the cascade (next acceptor in cascade order,
 * or MISS if none).
 */
export function printCascadeDebugSummary(
  traces: readonly CascadeTrace[],
  cascade: readonly Step[],
): void {
  const n = cascade.length;
  const labels = cascade.map((s) => s.path);
  const won = new Array<number>(n).fill(0);
  const could = new Array<number>(n).fill(0);
  const unique = new Array<number>(n).fill(0);
  const noScope = new Array<number>(n).fill(0);
  const fallTo: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  // Of the fallTo[i][j] cases, how many pick the SAME (startTime, endTime)
  // as the winner did. "Same" = both endpoints within TOL seconds.
  const fallToSame: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const fallToMiss = new Array<number>(n).fill(0);
  // Pairwise agreement among any two would-accept steps (regardless of who won).
  const pairBoth: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const pairSame: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const TOL = 0.1;
  // Disagreement detail: per pair (i,j), list of {preview, speaker, ri, rj, alignment}.
  type DisagreementCase = { preview: string; speaker: string; ri: MatchResult; rj: MatchResult; alignment: AlignmentWord<RefT>[] };
  const pairDisagreements: DisagreementCase[][][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => [] as DisagreementCase[]),
  );

  const topResult = (trace: LocateOneTrace, idx: number): MatchResult | null => {
    const r = trace.steps[idx].result;
    if (r.kind !== "matched" || r.results.length === 0) return null;
    return r.results[0];
  };
  const sameTime = (a: MatchResult, b: MatchResult): boolean =>
    Math.abs(a.startTime - b.startTime) < TOL && Math.abs(a.endTime - b.endTime) < TOL;

  for (const { trace, speaker, preview, alignment } of traces) {
    const w = trace.winnerIdx;
    let acceptors = 0;
    for (let i = 0; i < n; i++) {
      const st = trace.steps[i];
      if (!st.scopeAvailable) noScope[i]++;
      if (st.wouldAccept) {
        could[i]++;
        acceptors++;
      }
    }

    // Pairwise agreement across all wouldAccept pairs.
    for (let i = 0; i < n; i++) {
      if (!trace.steps[i].wouldAccept) continue;
      const ri = topResult(trace, i);
      if (!ri) continue;
      for (let j = i + 1; j < n; j++) {
        if (!trace.steps[j].wouldAccept) continue;
        const rj = topResult(trace, j);
        if (!rj) continue;
        pairBoth[i][j]++;
        if (sameTime(ri, rj)) pairSame[i][j]++;
        else pairDisagreements[i][j].push({ preview, speaker, ri, rj, alignment });
      }
    }

    if (w === null) continue;
    won[w]++;
    if (acceptors === 1) unique[w]++;

    // Deletion impact: what would win if step `w` were removed, AND does it
    // pick the same time?
    let next: number | null = null;
    for (let i = 0; i < n; i++) {
      if (i === w) continue;
      if (trace.steps[i].wouldAccept) {
        next = i;
        break;
      }
    }
    if (next === null) {
      fallToMiss[w]++;
    } else {
      fallTo[w][next]++;
      const winnerR = topResult(trace, w);
      const nextR = topResult(trace, next);
      if (winnerR && nextR && sameTime(winnerR, nextR)) {
        fallToSame[w][next]++;
      }
    }
  }

  const labelW = Math.max(...labels.map((l) => l.length), 4);
  const colW = 6;
  console.log(`\n   ── Cascade debug (${traces.length} segments) ──\n`);
  console.log(`   Per step:`);
  console.log(
    `     ${"Step".padEnd(labelW)}  ${"Won".padStart(colW)}  ${"Could".padStart(colW)}  ${"Unique".padStart(colW)}  ${"NoScope".padStart(colW)}`,
  );
  for (let i = 0; i < n; i++) {
    console.log(
      `     ${labels[i].padEnd(labelW)}  ${String(won[i]).padStart(colW)}  ${String(could[i]).padStart(colW)}  ${String(unique[i]).padStart(colW)}  ${String(noScope[i]).padStart(colW)}`,
    );
  }
  console.log(``);
  console.log(`   Read it as:`);
  console.log(`     Won     — first-wins under current cascade order`);
  console.log(`     Could   — Strategy returned a match passing acceptIf (regardless of who won)`);
  console.log(`     Unique  — won AND no other Step would have accepted (load-bearing)`);
  console.log(`     NoScope — Step skipped because Scope was unavailable / empty`);
  console.log(``);
  console.log(`   Deletion impact (where each Step's wins would fall, and whether the fallback picks the SAME time):`);
  for (let i = 0; i < n; i++) {
    if (won[i] === 0) continue;
    const parts: string[] = [];
    for (let j = 0; j < n; j++) {
      if (fallTo[i][j] > 0) {
        const same = fallToSame[i][j];
        const diff = fallTo[i][j] - same;
        parts.push(`${labels[j]}: ${fallTo[i][j]} (${same} same, ${diff} diff)`);
      }
    }
    if (fallToMiss[i] > 0) parts.push(`MISS: ${fallToMiss[i]}`);
    console.log(`     ${labels[i].padEnd(labelW)} (${won[i]} wins) → ${parts.join(", ") || "(none)"}`);
  }
  console.log(``);
  console.log(`   Pairwise agreement (when both steps wouldAccept, do they pick the same time?):`);
  console.log(`     Tolerance: ±${TOL.toFixed(2)}s on both endpoints`);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (pairBoth[i][j] === 0) continue;
      const same = pairSame[i][j];
      const diff = pairBoth[i][j] - same;
      const pct = ((same / pairBoth[i][j]) * 100).toFixed(0);
      console.log(`     ${labels[i].padEnd(labelW)} vs ${labels[j].padEnd(labelW)}  ${String(pairBoth[i][j]).padStart(4)} both → ${same} same, ${diff} diff (${pct}% agree)`);
    }
  }

  // Per-segment disagreement detail. Helps tell boundary slop (small dt)
  // apart from wrong-occurrence (large dt — different audio entirely).
  let anyDisagreements = false;
  for (let i = 0; i < n && !anyDisagreements; i++) {
    for (let j = i + 1; j < n && !anyDisagreements; j++) {
      if (pairDisagreements[i][j].length > 0) anyDisagreements = true;
    }
  }
  if (anyDisagreements) {
    console.log(``);
    console.log(`   Disagreement detail (Δstart, Δend in seconds — large = wrong audio occurrence; small = boundary slop):`);
    const wordsInRange = (alignment: AlignmentWord<RefT>[], start: number, end: number, padWords = 2): string => {
      // Words strictly inside [start, end], with up to padWords on each side bracketed.
      const inside: string[] = [];
      const before: string[] = [];
      const after: string[] = [];
      for (const w of alignment) {
        if (w.endTime < start) before.push(w.word);
        else if (w.startTime > end) after.push(w.word);
        else inside.push(w.word);
      }
      const lead = before.slice(-padWords).join(" ");
      const tail = after.slice(0, padWords).join(" ");
      const mid = inside.join(" ");
      const parts: string[] = [];
      if (lead) parts.push(`«${lead}»`);
      parts.push(mid || "(empty)");
      if (tail) parts.push(`«${tail}»`);
      return parts.join(" ");
    };
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const cases = pairDisagreements[i][j];
        if (cases.length === 0) continue;
        console.log(`     ${labels[i]} vs ${labels[j]} (${cases.length} cases):`);
        for (const c of cases) {
          const dStart = c.rj.startTime - c.ri.startTime;
          const dEnd = c.rj.endTime - c.ri.endTime;
          const fmtDelta = (d: number) => (d >= 0 ? `+${d.toFixed(2)}` : d.toFixed(2));
          const wi = wordsInRange(c.alignment, c.ri.startTime, c.ri.endTime);
          const wj = wordsInRange(c.alignment, c.rj.startTime, c.rj.endTime);
          const truncWi = wi.length > 200 ? wi.slice(0, 200) + "…" : wi;
          const truncWj = wj.length > 200 ? wj.slice(0, 200) + "…" : wj;
          console.log(
            `       [${c.speaker}] DRAFT: "${c.preview}"`
            + `\n         ${labels[i].padEnd(labelW)} ${formatTime(c.ri.startTime)}-${formatTime(c.ri.endTime)}: ${truncWi}`
            + `\n         ${labels[j].padEnd(labelW)} ${formatTime(c.rj.startTime)}-${formatTime(c.rj.endTime)}: ${truncWj}`
            + `\n         Δstart=${fmtDelta(dStart)}s Δend=${fmtDelta(dEnd)}s`,
          );
        }
      }
    }
  }
}
