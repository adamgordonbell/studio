/**
 * fst-edit-invariants.ts — the FROZEN acceptance predicates for FST inline edits.
 *
 * This is the one immovable artifact of the FST-editing build (its "hard gate").
 * Both the headless round-trip suite and the Playwright UI suite assert the
 * SAME predicates from here, so "the tests pass" means the edits are correct,
 * non-destructive, and persisted — independent of how they were issued.
 *
 * It reads ONLY shapes that already ship: ViewSegment (lib/fst/types), the /lint row, and
 * TrackEnergy (lib/audio/resolve-energy) windows. Pure — no I/O, no edit logic. Each
 * predicate returns {ok, detail} so a failing assertion names exactly what drifted.
 *
 * DO NOT weaken these to make a build pass. If the UI feels wrong, fix the affordance, not
 * the invariant (the soft-exit rule). New capabilities add predicates; they don't relax
 * existing ones.
 */

import type { ViewSegment } from "../lib/fst/types.js";

export interface Check {
  ok: boolean;
  detail: string;
}
const pass = (detail = ""): Check => ({ ok: true, detail });
const fail = (detail: string): Check => ({ ok: false, detail });

/** A /lint row, as served by fst-serve `/lint` (the subset the invariants key on). */
export interface LintRow {
  rule: string;
  category?: string;
  compTime: number | null;
  /** Source-time anchor (the flagged word/seam span). STABLE across comp-length changes —
   *  the identity basis (a trim/cut shifts comp-time downstream but never source time). */
  srcStart?: number;
  redact?: boolean;
  speaker?: string;
  text?: string;
  /** tau-cut-sound: the mute on offer (track time on its speaker's track) */
  mutes?: { speaker: string; s0: number; s1: number }[];
}

type Kept = Extract<ViewSegment, { type: "kept" }>;
const isKept = (s: ViewSegment): s is Kept => s.type === "kept";
const keptById = (segs: ViewSegment[], tauId: string): Kept | undefined =>
  segs.filter(isKept).find((s) => s.tauId === tauId);

/** Playable composition length — max kept/silence outEnd. */
export function compTotal(segs: ViewSegment[]): number {
  let t = 0;
  for (const s of segs) if (s.playable) t = Math.max(t, s.outEnd);
  return t;
}

// ─── trim invariants ──────────────────────────────────────────────────────────

/** The trimmed clip's moved edge landed at the requested source time (± eps). */
export function trimEdgeLanded(
  after: ViewSegment[],
  tauId: string,
  edge: "start" | "end",
  wantSrc: number,
  eps = 0.04, // ~ 1 frame
): Check {
  const s = keptById(after, tauId);
  if (!s) return fail(`trimmed clip ${tauId} missing after edit`);
  const got = edge === "end" ? s.sourceEnd : s.sourceStart;
  const d = Math.abs(got - wantSrc);
  return d <= eps
    ? pass(`${edge} @ ${got.toFixed(3)} (want ${wantSrc.toFixed(3)}, Δ${d.toFixed(3)})`)
    : fail(`${edge} landed ${got.toFixed(3)}, want ${wantSrc.toFixed(3)} (Δ${d.toFixed(3)} > ${eps})`);
}

/** Composition length shrank by exactly the trimmed span (± eps). */
export function compShrankBy(before: ViewSegment[], after: ViewSegment[], wantDelta: number, eps = 0.04): Check {
  const got = compTotal(before) - compTotal(after);
  const d = Math.abs(got - wantDelta);
  return d <= eps
    ? pass(`comp −${got.toFixed(3)}s (want −${wantDelta.toFixed(3)})`)
    : fail(`comp changed by ${got.toFixed(3)}s, want ${wantDelta.toFixed(3)} (Δ${d.toFixed(3)} > ${eps})`);
}

/** Every kept clip EXCEPT the edited one keeps its source content [sourceStart,sourceEnd]
 *  — no collateral re-cut of a neighbour (their output positions may shift as the comp
 *  shortens; the source bytes they reference must not). */
export function othersSourceIdentical(before: ViewSegment[], after: ViewSegment[], changedTauId: string, eps = 1e-4): Check {
  const b = new Map(before.filter(isKept).map((s) => [s.tauId, s]));
  for (const s of after.filter(isKept)) {
    if (s.tauId === changedTauId) continue;
    const o = b.get(s.tauId);
    if (!o) return fail(`clip ${s.tauId} appeared after edit (not in before)`);
    if (Math.abs(o.sourceStart - s.sourceStart) > eps || Math.abs(o.sourceEnd - s.sourceEnd) > eps) {
      return fail(
        `clip ${s.tauId} source drifted: [${o.sourceStart.toFixed(3)},${o.sourceEnd.toFixed(3)}] → [${s.sourceStart.toFixed(3)},${s.sourceEnd.toFixed(3)}]`,
      );
    }
  }
  return pass(`${after.filter(isKept).length - 1} other clip(s) source-identical`);
}

/** Clips OUTPUT-ordered before the edited clip keep their outStart (the trim only moves
 *  what comes after). Catches a trim that corrupts earlier positions. */
export function precedingOutStartsIdentical(before: ViewSegment[], after: ViewSegment[], changedTauId: string, eps = 1e-3): Check {
  const edited = keptById(before, changedTauId);
  if (!edited) return fail(`changed clip ${changedTauId} not in before`);
  const cut = edited.outStart;
  const b = new Map(before.filter(isKept).map((s) => [s.tauId, s]));
  for (const s of after.filter(isKept)) {
    if (s.tauId === changedTauId) continue;
    const o = b.get(s.tauId);
    if (!o || o.outStart >= cut - eps) continue; // only clips that started before the edit
    if (Math.abs(o.outStart - s.outStart) > eps) {
      return fail(`clip ${s.tauId} before the edit moved: outStart ${o.outStart.toFixed(3)} → ${s.outStart.toFixed(3)}`);
    }
  }
  return pass("preceding clips fixed");
}

// ─── redact invariants ────────────────────────────────────────────────────────

/** The redact held the composition length constant (the gain:0 spacer back-filled the span). */
export function compLengthUnchanged(before: ViewSegment[], after: ViewSegment[], eps = 0.04): Check {
  const d = Math.abs(compTotal(before) - compTotal(after));
  return d <= eps ? pass(`comp length held (${compTotal(after).toFixed(3)}s)`) : fail(`comp length moved by ${d.toFixed(3)}s > ${eps}`);
}

/** Every kept clip keeps its source content across the redact — the comp clips reference the
 *  same combined span; only the per-track lane underneath went silent. */
export function allKeptSourceIdentical(before: ViewSegment[], after: ViewSegment[], eps = 1e-3): Check {
  const b = before.filter(isKept);
  const a = after.filter(isKept);
  if (b.length !== a.length) return fail(`kept-clip count changed ${b.length} → ${a.length}`);
  for (let i = 0; i < b.length; i++) {
    if (Math.abs(b[i].sourceStart - a[i].sourceStart) > eps || Math.abs(b[i].sourceEnd - a[i].sourceEnd) > eps) {
      return fail(`clip #${i} source drifted across redact`);
    }
  }
  return pass(`${a.length} comp clip(s) source-identical across redact`);
}

// ─── lint-oracle invariants (the lint IS the oracle) ──────────────────────────

/** Identity of a lint row: rule + category + speaker + redact + SOURCE-time bucket (0.5s).
 *  Keyed on source time, not comp time, so a length-changing edit (trim/cut shifts every
 *  downstream comp-time) doesn't make untouched problems look new — their source anchor is
 *  unchanged. Falls back to comp-time only when a row carries no source anchor (doc-global
 *  issues). Two rows with the same identity are "the same problem". */
export function rowIdentity(r: LintRow): string {
  const anchor = r.srcStart != null ? r.srcStart : r.compTime;
  const t = anchor == null ? "·" : (Math.round(anchor * 2) / 2).toFixed(1);
  return [r.rule, r.category ?? "", r.speaker ?? "", r.redact ? "redact" : "", t].join("|");
}

/** The specific problem the user clicked is GONE after the edit + re-lint. */
export function issueCleared(afterRows: LintRow[], target: LintRow): Check {
  const id = rowIdentity(target);
  const still = afterRows.some((r) => rowIdentity(r) === id);
  return still ? fail(`issue still present: ${id}`) : pass(`cleared: ${id}`);
}

/** The edit introduced NO new problem (every after-row identity existed before). A
 *  resolved seam/filler may reveal nothing new; a regression shows up here. */
export function noNewIssues(beforeRows: LintRow[], afterRows: LintRow[]): Check {
  const had = new Set(beforeRows.map(rowIdentity));
  const fresh = afterRows.filter((r) => !had.has(rowIdentity(r)));
  return fresh.length === 0
    ? pass(`no new issues (${afterRows.length} rows, all pre-existing)`)
    : fail(`${fresh.length} new issue(s): ${fresh.map(rowIdentity).slice(0, 4).join(" ; ")}`);
}

/** No `tau-text-drift` row exists (a redact that botched the rebuild would create one). */
export function noTextDrift(afterRows: LintRow[]): Check {
  const drift = afterRows.filter((r) => r.rule === "tau-text-drift");
  return drift.length === 0 ? pass("no tau-text-drift") : fail(`${drift.length} tau-text-drift row(s)`);
}

// ─── audio invariants (used where per-track energy is available) ───────────────

const dB = (x: number): number => 20 * Math.log10(x + 1e-12);

/** Mean RMS over [i0,i1) of an rms array, in dB. */
function meanDbOf(rms: ArrayLike<number>, hz: number, t0: number, t1: number): number {
  const lo = Math.max(0, Math.round(t0 * hz));
  const hi = Math.min(rms.length, Math.round(t1 * hz));
  let s = 0;
  let n = 0;
  for (let i = lo; i < hi; i++) {
    s += rms[i] * rms[i];
    n++;
  }
  return dB(n ? Math.sqrt(s / n) : 0);
}

/** A rendered window (e.g. the redacted lane) is effectively silent over [s0,s1]. Used with
 *  audio the SERVER renders from the EDITED doc (so the spacer's gain:0 actually shows). */
export function windowSilent(rms: ArrayLike<number>, hz: number, s0: number, s1: number, floorDb = -55): Check {
  const m = meanDbOf(rms, hz, s0, s1);
  return m <= floorDb ? pass(`window ${m.toFixed(0)}dB ≤ ${floorDb}`) : fail(`window ${m.toFixed(0)}dB > ${floorDb} (not silent)`);
}

/** Two equal-length rendered windows are sample-identical (the kept track's audio over the
 *  redacted span is byte-identical — the redact touched only the other lane). */
export function windowsIdentical(a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-6): Check {
  if (a.length !== b.length) return fail(`window length ${a.length} vs ${b.length}`);
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > eps) return fail(`sample ${i} differs (${a[i]} vs ${b[i]})`);
  }
  return pass(`${a.length} samples identical`);
}
