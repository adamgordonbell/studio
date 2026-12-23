/**
 * spread-crosstalk-edits.ts — batch auto-resolve of every crosstalk lint row.
 *
 * The manual FST move, automated. `tauCrosstalkRule` is a `suspicion`-class rule, so
 * the generic `lint --fix` (assertion-only, see `collectFixEdits`) never touches it —
 * a talk-over being charming vs messy is editorial. But it has a per-row RESOLVE
 * action in FST: the two spread-direction buttons, each priced. This op is the batch
 * form of hitting the TURN-DIRECTION button on every row (see "Direction" below) — the
 * sibling of `redact-bleeds` (crosstalk-bleed). Same detector, same `data.spreads` offers,
 * same shared `computeSpreadEdits`, same action-log/revert — nothing here re-implements
 * detection. (`remove-continuers` is NOT the continuer rows' batch: it has its own
 * energy-burst detector; see docs/crosstalk-turns.md.)
 *
 * Ordering: spreads insert silence, shifting every later sequence position by `d`.
 * Rows apply LATEST-FIRST (descending s0), but a spread's lowest insert is pSecond —
 * the start of the moved phrase, which can sit BELOW the next row's span. So only
 * spans below the lowest insert so far stay valid; a row above it lies inside an
 * applied spread's window and is marked covered (see `applySpreadRows`). Rows are
 * also deduped per sequence span first: the lint emits one row per composition.
 *
 * Direction follows the TURN, not the price (2026-12-03): the speaker who holds or
 * finishes the floor plays first and the one coming in is moved after it —
 * first = holder, second = interloper for takeover / both-continue / yield, reversed
 * for finishing-speaker (the rule's "interloper" there is the outgoing speaker; the
 * early starter waits). The other direction is only a FALLBACK, taken when the logical
 * one has no viable plan (phrase edges simultaneous → "nothing to spread", no word
 * anchor) or fails to apply, and the row records that it fell back. Cheapest-first used
 * to pick the direction that happened to price lowest, which on a real episode often moved the
 * holder's own continuing sentence behind the interjection.
 *
 * Cost cap (opt-in, `--max-spread <s>`; off by default while the owner listens to the
 * dear ones): a row whose turn-consistent spread would inject more than `maxCost` is
 * left for manual, with the price in the reason. A
 * big d means the moved phrase's walk to a real silence spans a long stretch of
 * continuous speech on BOTH tracks — the shift has to clear every word pair in that
 * window — which is a restructuring, not a de-overlap.
 *
 * Doubled words (the interloper's run repeats the holder's words at the same moment —
 * said together, or bleed past the guard) are never auto-spread: which side is the
 * "holder" is arbitrary there, and a spread plays the words twice.
 *
 * Only the lint's `crosstalk` category is planned. Interjections are `continuer` (the
 * holder talked straight on) and stay in FST for a listen-through.
 *
 * Guard: a row whose interloper run has no words (a wordless laugh / nonverbal
 * both-voiced burst) is skipped — spread has no phrase edge to move and would
 * interleave the other speaker into the laugh's gaps. Left for manual + revert.
 * Loud-cut-that-is-really-overlap rows are a separate extension, not handled here.
 */

import { requireSeqSpan } from "./lint/finding-span.js";
import { asSeq, earlier, type SeqT } from "./clock-types.js";
import type { DescriptDocument, ResolvedProject, SequenceScope } from "./types.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";
import type { SpreadOffer } from "./offer.js";
import { issuesOf, runLint } from "./lint/index.js";
import { tauCrosstalkRule } from "./lint/rules/tau-crosstalk.js";
import { turnDirection, type Turn, type TurnSub } from "./turn-direction.js";
import { computeSpreadEdits, findSpreadSpacers } from "./spread-edits.js";
import { applyEdits } from "./store/apply-edits.js";
import { partialRebuildBase } from "./store/partial-rebuild.js";
import type { Edit } from "./store/types.js";
import { newActionId, type ResolvedEntry } from "./fst/resolved.js";
import { formatTimeTenths } from "./utils.js";
import type { RuleName } from "./lint/rule-names.js";
import type { SeqRefId } from "./id-types.js";

/** A guard, not a live path for crosstalk: minimalShift seeds d ≥ overlap + gap, so a
 *  crosstalk offer never prices this low (the planner throws instead when there's nothing
 *  to move). Kept so a degenerate offer from any payload is never applied as a no-op. */
const DEGENERATE_D = 0.01;

/** The crosstalk rule's per-row payload (`Issue.data`). */
export interface CrosstalkData {
  srcStart: number; // SEQUENCE-clock span — what SpreadSpec.s0/s1 expect
  srcEnd: number;
  text?: string; // interloper's utterance-run text
  runWords?: number; // guarded word count in that run
  interloper?: string;
  /** Floor holder (the rule's word-mass pick). */
  holder?: string;
  /** Turn category + floor-switch subtype (tau-crosstalk classifyTurn). */
  turn?: Turn;
  turnSub?: TurnSub;
  /** The interloper's run repeats the holder's words at the same moment (said together, or bleed). */
  doubled?: boolean;
  spreads?: SpreadOffer[];
}

/** Why a row is not auto-spread (the batch's buckets). */
export type SkipKind = "no-words" | "no-offer" | "capped" | "interjection" | "doubled" | "apply-failed";

/**
 * Reduce one crosstalk row's payload to its offers in APPLY order — the turn-consistent
 * direction first, the other as fallback — plus a skip reason if it can't be
 * auto-spread. Pure: the batch's whole decision policy (no-words guard, interjection
 * guard, no-offer, direction, cost cap) lives here so it's testable without audio.
 *
 * `fallback` is set when the logical direction has no viable offer (the planner threw,
 * so the rule left it out — or, as a guard, it priced degenerate) and the other direction
 * is offered instead. The cap applies
 * to whichever direction would actually be applied first: a dear logical direction is
 * NOT swapped for a cheaper reversed one — that's the wrong-speaker move the turn logic
 * exists to prevent — it's capped and left for manual.
 */
export function selectSpread(
  data: CrosstalkData,
  opts: { maxCost?: number } = {},
): { offers: SpreadOffer[]; skip?: string; skipKind?: SkipKind; fallback?: string; logical?: { first: string; second: string } } {
  const maxCost = opts.maxCost ?? Infinity;
  const text = (data.text ?? "").trim();
  const all = [...(data.spreads ?? [])];
  const viable = all.filter((o) => o.d > DEGENERATE_D);
  const logical =
    data.holder && data.interloper && data.turn ? turnDirection(data.turnSub, data.holder, data.interloper) : undefined;
  const isLogical = (o: SpreadOffer) => !!logical && o.first === logical.first && o.second === logical.second;
  // logical first, then the other; with no turn info (older payloads) cheapest-first, as before
  const offers = logical
    ? [...viable.filter(isLogical), ...viable.filter((o) => !isLogical(o))]
    : [...viable].sort((a, b) => a.d - b.d);
  const base = { offers, ...(logical ? { logical } : {}) };
  if (data.turn === "interjection") {
    return { ...base, offers: [], skipKind: "interjection", skip: "interjection — the holder talks straight on; left for a listen-through in FST" };
  }
  if (data.doubled) {
    return { ...base, offers: [], skipKind: "doubled", skip: "doubled words — the same words on both tracks at once (said together, or bleed); listen before choosing a side" };
  }
  if (!text || (data.runWords ?? 0) === 0) {
    return { ...base, skipKind: "no-words", skip: "no-words (likely laugh / nonverbal) — leave for manual + revert" };
  }
  if (offers.length === 0) {
    return { ...base, skipKind: "no-offer", skip: "no spread offer (phrase edge not resolvable)" };
  }
  const fallback =
    logical && !isLogical(offers[0])
      ? `turn says ${logical.first}→${logical.second} but that direction has no viable plan; using ${offers[0].first}→${offers[0].second}`
      : undefined;
  if (offers[0].d > maxCost) {
    return {
      ...base,
      ...(fallback ? { fallback } : {}),
      skipKind: "capped",
      skip: `capped — ${offers[0].first}→${offers[0].second} would inject ${offers[0].d.toFixed(1)}s (> ${maxCost}s cap); left for manual`,
    };
  }
  return { ...base, ...(fallback ? { fallback } : {}) };
}

/** A planned crosstalk row: its priced direction offers, or a skip reason. */
export interface CrosstalkRow {
  /** the finding's span, SEQUENCE time */
  s0: SeqT;
  s1: SeqT;
  /** True collision magnitude seeding minimalShift (see SpreadSpec.overlap). Unset for
   *  crosstalk rows (s0/s1 IS the overlap, the default); the tight-seam batch sets it so
   *  a wide graze span doesn't inflate the apply-time d past the priced value. */
  overlap?: number;
  /** Pad-to-target clearance the row was priced with (see SpreadSpec.gap). Unset for
   *  crosstalk (defaults to TURN_GAP); the tight-seam batch sets it so the applied gap
   *  lands at the same target the offer was priced for. */
  gap?: number;
  text: string;
  /** Interloper (the speaker talked over) — for display. */
  interloper?: string;
  holder?: string;
  turn?: Turn;
  turnSub?: TurnSub;
  /** The turn-consistent direction (holder first, or reversed for finishing-speaker). */
  logical?: { first: string; second: string };
  /** Set when the applied direction is not the logical one, and why. */
  fallback?: string;
  /** Direction offers in apply order — turn-consistent first. Empty when skipped. */
  offers: SpreadOffer[];
  /** Cost cap the row was planned under (re-checked at apply time on the real d). */
  maxCost?: number;
  /** The direction actually applied (set post-apply), and its cost. */
  applied?: SpreadOffer;
  /** Set when this row is not auto-spread; the human-readable reason. */
  skip?: string;
  skipKind?: SkipKind;
  /** Set when an earlier-applied spread in the batch already re-timed this row's span
   *  (it sits inside that spread's [pSecond, pFirst] window), so it is not spread again. */
  covered?: string;
}

/** Two rows are the SAME sequence crosstalk when their spans overlap by at least this
 *  fraction of the shorter one. The lint emits one row per composition that plays the
 *  span, so a span reused by 2–3 comps arrives as 2–3 near-identical rows (±10ms). */
const SAME_SPAN_FRAC = 0.5;

/**
 * Collapse rows that describe the same SEQUENCE span. The crosstalk rule scans every
 * composition, so a span that one project plays in three comps comes back three times;
 * the batch acts on the sequence, so each copy after the first would spread the same
 * phrases again (stacking silence) or, once the first copy shifted the track, plan
 * against a stale span. Keeps one row per span: an actionable one over a skipped one,
 * then the widest. Input/output sorted by s0.
 */
export function dedupeSequenceRows(rows: CrosstalkRow[]): CrosstalkRow[] {
  const sorted = [...rows].sort((a, b) => a.s0 - b.s0);
  const out: CrosstalkRow[] = [];
  const better = (a: CrosstalkRow, b: CrosstalkRow) =>
    !a.skip !== !b.skip ? (!a.skip ? a : b) : a.s1 - a.s0 >= b.s1 - b.s0 ? a : b;
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last) {
      const ov = Math.min(last.s1, r.s1) - Math.max(last.s0, r.s0);
      const shorter = Math.min(last.s1 - last.s0, r.s1 - r.s0);
      if (ov > 0 && ov >= SAME_SPAN_FRAC * shorter) {
        out[out.length - 1] = better(last, r);
        continue;
      }
    }
    out.push(r);
  }
  return out;
}

/** One applied spread from `applySpreadRows`. */
export interface AppliedSpread {
  row: CrosstalkRow;
  offer: SpreadOffer;
  plan: { pFirst: SeqT; pSecond: SeqT; d: number };
  spacers?: { first: string; second: string };
}

/**
 * Apply rows LATEST-FIRST onto a running copy, each row's offers in the order
 * `selectSpread` put them (turn direction first for crosstalk, cheapest first for
 * tight-seam); a later offer is tried only when an earlier one throws, and the row then
 * records `fallback`.
 *
 * Latest-first alone does NOT keep the remaining rows' spans valid: a spread inserts on
 * the second speaker's track at pSecond, the START of that speaker's phrase, which walks
 * back from the overlap — often to before the next-processed row's span. Every sequence
 * instant at/after the lowest insertion point so far (`floor`) has been re-timed on at
 * least one track; a stale span there maps into the new spacer (seqToTrack null), planWith
 * falls back to the sequence value for one end and the raw value for the other, and the
 * anchor search fails with a reversed "no word anchor ... 1655.05–1654.93s" span.
 * So: a row starting at/after `floor` is inside an applied spread's window — already
 * de-overlapped — and is marked covered; a row straddling `floor` is planned on its
 * still-valid part [s0, floor).
 */
const DEFER_REBUILD = (): boolean => process.env.SPREAD_DEFER_REBUILD !== "0";

export function applySpreadRows(
  project: ResolvedProject,
  rows: CrosstalkRow[],
  opts: { labelsDir?: string } = {},
): { project: ResolvedProject; captured: AppliedSpread[]; applied: CrosstalkRow[] } {
  const applicable = rows.filter((r) => !r.skip).sort((a, b) => b.s0 - a.s0); // latest first
  let cur = project;
  const pendingRebuild = new Set<SeqRefId>(); // sequences whose combined transcript is rebuilt once, after the loop
  const tail: Edit[] = []; // every row's non-track edits, in apply order
  // what the one rebuild diffs against: each sequence's words BEFORE the batch
  const bases = new Map((project.sequences ?? []).map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)] as const));
  let floor = asSeq(Infinity); // lowest sequence instant any applied spread re-timed
  let floorBy: CrosstalkRow | null = null; // the row whose spread set it
  const captured: AppliedSpread[] = [];
  const applied: CrosstalkRow[] = [];
  for (const r of applicable) {
    if (floorBy && r.s0 >= floor - 1e-6) {
      r.covered = `inside the spread at ${formatTimeTenths(floorBy.s0)} (its window starts ${formatTimeTenths(floor)}) — already re-timed; re-lint to confirm`;
      continue;
    }
    const s1 = earlier(r.s1, floor);
    let lastErr = "";
    for (const [k, offer] of r.offers.entries()) {
      try {
        const { edits, stats } = computeSpreadEdits(cur, {
          first: offer.first,
          second: offer.second,
          s0: r.s0,
          s1,
          ...(r.overlap != null ? { overlap: Math.min(r.overlap, s1 - r.s0) } : {}),
          ...(r.gap != null ? { gap: r.gap } : {}),
          ...(opts.labelsDir ? { labelsDir: opts.labelsDir } : {}),
        });
        // the priced d was on the original doc; the cap holds on what is actually paid
        if (r.maxCost != null && stats.plan.d > r.maxCost) {
          r.skip = `capped — ${offer.first}→${offer.second} would inject ${stats.plan.d.toFixed(1)}s at apply time (> ${r.maxCost}s cap); left for manual`;
          r.skipKind = "capped";
          break;
        }
        if (DEFER_REBUILD()) {
          // Latest-first: a spread moves only what is after it, and planning the next row reads
          // only the tracks. So apply the track inserts now and queue the rest — the comp
          // renumbering, the sequence length, the transcript rebuild — to run once, in the same
          // order, after the loop. Same document, without a whole-project rebuild per row.
          const now = edits.filter((e) => e.type === "replaceTau");
          for (const e of edits) {
            if (e.type === "replaceTau") continue;
            if (e.type === "rebuildSequenceAlignment") pendingRebuild.add(e.sequenceMediaRefId);
            else tail.push(e);
          }
          cur = applyEdits(cur, now, { rebuildLater: true });
        } else {
          cur = applyEdits(cur, edits);
        }
        if (k > 0 && !r.fallback) {
          r.fallback = `${r.offers[0].first}→${r.offers[0].second} failed to apply (${lastErr}); used ${offer.first}→${offer.second}`;
        }
        const spacers = findSpreadSpacers(cur, stats.plan);
        captured.push({ row: r, offer, plan: { pFirst: stats.plan.pFirst, pSecond: stats.plan.pSecond, d: stats.plan.d }, spacers: spacers ?? undefined });
        r.applied = { ...offer, d: stats.plan.d }; // the cost actually paid
        applied.push(r);
        const lo = earlier(stats.plan.pSecond, stats.plan.pFirst);
        if (lo < floor) {
          floor = lo;
          floorBy = r;
        }
        break;
      } catch (e) {
        lastErr = (e as Error).message;
      }
    }
    if (!r.applied && !r.skip) {
      r.skip = `apply-failed (${r.offers.length > 1 ? "both directions" : "the only direction"}): ${lastErr}`;
      r.skipKind = "apply-failed";
    }
  }
  if (tail.length || pendingRebuild.size) {
    cur = applyEdits(
      cur,
      [...tail, ...[...pendingRebuild].map((id) => ({ type: "rebuildSequenceAlignment" as const, sequenceMediaRefId: id }))],
      { rebuildBases: bases },
    );
  }
  return { project: cur, captured, applied };
}

/**
 * Run the crosstalk lint and reduce each row to its priced direction offers (or a
 * skip). Pure — no edits applied. `rawDoc` is the raw server document (what `runLint`
 * reads); `tracks` is per-speaker source energy (two tracks). Rows are returned
 * sorted by s0 ascending (display order).
 */
/**
 * A freshly-created project's full-sequence composition is a single passthrough tau
 * spanning the whole sequence. The crosstalk detector skips any comp with < 4 audio
 * taus (`isCutComp`, lib/cut-comp.ts), so it would never scan it. Return
 * a DETECTION-ONLY clone with each such passthrough comp tau split into N contiguous
 * taus over the same range — the scan reads track RMS + words over the tau time ranges,
 * so an even split changes nothing but clearing the guard. The spreads that follow use
 * sequence-clock spans, independent of this split, and apply to the real (unsplit) doc.
 *
 * A comp tau is a "passthrough" when its single tau references a combined-sequence ref
 * (`seqIds`, from `project.sequences[].mediaRef.id` — the raw doc has no top-level
 * sequence list) and spans the whole thing. Only those are split.
 */
function withScannablePassthroughComps(rawDoc: DescriptDocument, seqIds: Set<string>): DescriptDocument {
  type RawTau = { id: string; audioSegment?: { mediaRefId?: string; offset?: number; duration?: number } };
  type RawComp = { composition?: { timeline?: { superTau?: { taus?: RawTau[] } } } } & { timeline?: { superTau?: { taus?: RawTau[] } } };
  const doc = rawDoc as unknown as { compositions?: RawComp[] };
  if (seqIds.size === 0 || !doc.compositions?.some((c) => (c.composition ?? c).timeline?.superTau?.taus?.length === 1)) {
    return rawDoc; // nothing to split
  }
  const clone = structuredClone(rawDoc) as unknown as { compositions?: RawComp[] };
  for (const c of clone.compositions ?? []) {
    const comp = c.composition ?? c;
    const superTau = comp.timeline?.superTau;
    if (superTau?.taus?.length !== 1) continue;
    const t = superTau.taus[0];
    const a = t.audioSegment;
    if (!a?.mediaRefId || !seqIds.has(a.mediaRefId) || a.offset == null || a.duration == null || a.duration < 4) continue;
    const N = Math.max(4, Math.round(a.duration / 120));
    const q = a.duration / N, { offset } = a;
    superTau.taus = Array.from({ length: N }, (_, k) => ({
      ...t,
      id: `spx-${k}-${t.id}`,
      audioSegment: { ...a, offset: offset + k * q, duration: q },
    }));
  }
  return clone as unknown as DescriptDocument;
}

export function planSpreadCrosstalk(
  rawDoc: DescriptDocument,
  tracks: TrackEnergy[],
  seqIds: Set<string>,
  opts: { maxCost?: number; scope?: SequenceScope } = {},
): CrosstalkRow[] {
  // within the caller's sequence scope (lib/sequence-twins.ts): a twin's tracks and compositions are not read
  const res = runLint(withScannablePassthroughComps(rawDoc, seqIds), [tauCrosstalkRule], { tracks, ...(opts.scope ? { scope: opts.scope } : {}) });
  const issues = issuesOf([...res.issuesByRule.values()].flat(), "tau-crosstalk").filter((i) => i.data.category === "crosstalk");
  const rows: CrosstalkRow[] = [];
  for (const { data: d } of issues) {
    const maxCost = opts.maxCost;
    const sel = selectSpread(d, { maxCost });
    rows.push({
      ...requireSeqSpan(d, "spread-crosstalk"),
      text: (d.text ?? "").trim(),
      interloper: d.interloper,
      holder: d.holder,
      turn: d.turn,
      turnSub: d.turnSub,
      offers: sel.offers,
      ...(maxCost != null ? { maxCost } : {}),
      ...(sel.logical ? { logical: sel.logical } : {}),
      ...(sel.fallback ? { fallback: sel.fallback } : {}),
      ...(sel.skip ? { skip: sel.skip, skipKind: sel.skipKind } : {}),
    });
  }
  return dedupeSequenceRows(rows);
}

export interface SpreadCrosstalkResult {
  /** The project after every applicable spread (latest-first) is applied. */
  project: ResolvedProject;
  /** One action-log row per applied spread — record after save. These are RESOLVED
   *  rows (each spread resolves a `tau-crosstalk` finding, the batch form of the FST
   *  resolve button), so FST History gives them a jump target + the interloper text,
   *  and they list in the resolved chip like `remove-continuers` does. */
  entries: ResolvedEntry[];
  /** Every planned row, in display order, each stamped with what happened. */
  rows: CrosstalkRow[];
  /** Rows spread, in apply order (latest-first). */
  applied: CrosstalkRow[];
  /** Rows deliberately not spread (guard / no-offer / apply-failure). */
  skipped: CrosstalkRow[];
  /** Rows not spread because an applied neighbour's window already re-timed them. */
  covered: CrosstalkRow[];
  /** Total silence injected (sum of applied cost). */
  totalSilence: number;
}

/**
 * Apply planned rows and build the batch result — the shared tail of the crosstalk and
 * tight-seam batches. Applies each row latest-first onto a running project copy
 * (`applySpreadRows`) and captures a resolved action-log row (with post-apply spacer ids
 * for drift-proof revert) per applied spread; `label` gives each entry its rule + message.
 *
 * History jump: each row records `s0`/`s1` in the FINAL sequence clock so FST's
 * `seqToComp(s0)` lands on the overlap. A spread inserts `d` of silence at its own
 * point, so a row's original span drifts DOWN by the silence inserted BELOW it. We
 * apply latest-first (silence above a row never moves it), then add each row's
 * cumulative below-silence back so the recorded span points at where the overlap
 * now sits, not where it started.
 */
export function finishSpreadBatch(
  project: ResolvedProject,
  rows: CrosstalkRow[],
  label: (row: CrosstalkRow, offer: SpreadOffer) => { rule: RuleName; category?: string; message: string },
): SpreadCrosstalkResult {
  const { project: cur, captured, applied } = applySpreadRows(project, rows);
  const belowShift = new Map<CrosstalkRow, number>();
  let cum = 0;
  for (const c of [...captured].sort((a, b) => a.row.s0 - b.row.s0)) {
    belowShift.set(c.row, cum);
    cum += c.plan.d;
  }
  const at = new Date().toISOString();
  const entries: ResolvedEntry[] = captured.map((c) => {
    const shift = belowShift.get(c.row) ?? 0;
    return {
      id: newActionId(),
      op: `spread:${c.offer.first}→${c.offer.second}`,
      at,
      ...label(c.row, c.offer),
      speaker: c.row.interloper,
      s0: asSeq(c.row.s0 + shift), // tau-crosstalk files on sequence time
      s1: asSeq(c.row.s1 + shift),
      spread: {
        first: c.offer.first,
        second: c.offer.second,
        pFirst: c.plan.pFirst,
        pSecond: c.plan.pSecond,
        d: c.plan.d,
        ...(c.spacers ? { spacerIds: c.spacers } : {}),
      },
    };
  });
  const skipped = rows.filter((r) => r.skip);
  const covered = rows.filter((r) => r.covered);
  const totalSilence = applied.reduce((s, r) => s + (r.applied?.d ?? 0), 0);
  return { project: cur, entries, rows, applied, skipped, covered, totalSilence };
}

/**
 * Plan + apply the whole crosstalk batch (`finishSpreadBatch`): every row's offers in turn
 * direction first, one drift-compensated resolved entry (rule `tau-crosstalk`) per applied
 * spread. Returns the final project and the entries for the caller to `addResolved` after
 * it saves.
 */
export function computeSpreadCrosstalk(
  project: ResolvedProject,
  rawDoc: DescriptDocument,
  tracks: TrackEnergy[],
  opts: { maxCost?: number } = {},
): SpreadCrosstalkResult {
  const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id).filter(Boolean));
  const rows = planSpreadCrosstalk(rawDoc, tracks, seqIds, { ...opts, ...(project.scope ? { scope: project.scope } : {}) });
  return finishSpreadBatch(project, rows, (row, offer) => ({
    rule: "tau-crosstalk",
    category: "crosstalk",
    message: row.text || `crosstalk de-overlapped (${offer.first}→${offer.second})`,
  }));
}
