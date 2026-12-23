/**
 * panel-rows.ts — the rows of the editor's two lists: the Problems panel (`/lint`) and History
 * (`/history`), worked out from what the server has in hand.
 *
 * Pure: the project, the findings, the action log, the ignores and the question sets come in, the
 * reply goes out. Reading those files, scoping the log over sequence twins, and keeping the reply
 * (reply-cache.ts) are cli/fst/read-routes.ts's.
 */

import { sceneClocks, trackToSeq, rawSpanToComp } from "../audio/track-clock.js";
import { asComp, asRef, asSeq, later, between, playedLen, plus, refAsSeq, refAsTrack, type CompT, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import type { TrackName } from "../id-types.js";
import { atComp, findingText, placedIn } from "../lint/finding-time.js";
import { spanClockOfRule } from "../lint/finding-span.js";
import { currentRule, storedCategory, type RuleName } from "../lint/rule-names.js";
import type { Issue } from "../lint/types.js";
import { spreadSeqPos, type SpreadRecord } from "../spread-edits.js";
import { tightSeamInComp } from "../tight-seam-in-comp.js";
import { turnDirection } from "../turn-direction.js";
import type { ResolvedComposition, ResolvedProject } from "../types.js";
import type { SilenceTile } from "./absorb.js";
import { deriveViewSegments } from "./derive-segments.js";
import { durableSpans, probeOfRow, rawEntries, recordedSeqSpan, sameFinding, stamped, type FindingId } from "./finding-id.js";
import type { IgnoreEntry } from "./ignores.js";
import { isAnswered, isPointMark, rowQuestion, type MarkSet, type PointMark, type readFeedback } from "./marks.js";
import { isResolvedEntry, listedInComp, resolvedText, reversedIds, REVERSED_IN_LOG, type ActionEntry } from "./resolved.js";
import type { RevertPlan } from "./revert.js";
import type { FindingRow, HistoryRow, LintResponse, LintRow, PanelMarkRow, QuestionSetSummary } from "./routes.js";
import { seqMappers } from "./seq-mappers.js";
import { planSliver } from "./sliver-plan.js";
import { findingTier } from "./tier.js";

/** What both lists are built from. */
export interface PanelInput {
  /** the open head, in the open scope */
  project: ResolvedProject;
  /** the composition the list is for */
  comp: ResolvedComposition;
  /** its name as the request gave it: what comp-tagged findings and rows are compared with */
  compName: string;
  /** the action log as this scope sees it, oldest first */
  log: ActionEntry[];
  ignores: readonly IgnoreEntry[];
  /** `computeRevert` against `project` (the server memoises it per head) */
  revertPlan: (e: ActionEntry) => RevertPlan;
}

export interface LintRowsInput extends PanelInput {
  /** the head's findings, stamped (finding-id.ts) */
  issues: readonly Issue[];
  /** Silence map for the absorb offer, keyed by the mediaRefId comp taus actually cite. Comp clips
   *  normally reference the COMBINED sequence ref, so the honest question for them is "is the
   *  combined audio silent here", which is combineLabelings' silence INTERSECTION (silent only
   *  where every covering track is). Per-track refs are keyed too, for the duplicate-audio-tracks
   *  case where comp taus cite a track directly. The lift is not free: empty when no finding is a
   *  sliver. */
  absorbTiles: Record<string, SilenceTile[]>;
  /** the question sets with their answers; null leaves questions out of the reply */
  questions: { set: MarkSet; answers: ReturnType<typeof readFeedback> }[] | null;
}

/** Whether a logged row's ↩ is offered, and why not: one answer for the Problems panel and History.
 *  Two independent reasons, asked of two different things: the LOG (has this already been undone?)
 *  and the DOCUMENT (is the material still in a state an inverse can address?). Without the log's,
 *  a row an undo had already reversed still offered ↩ whenever computeRevert could see a way to
 *  invert it — which for a restored cut it usually can, so the click applied a second, redundant
 *  edit. Log first: it is cheaper, and its reason is the more useful one (redo, don't re-revert). */
function revertVerdicts(log: ActionEntry[], revertPlan: PanelInput["revertPlan"]): (e: ActionEntry) => { ok: boolean; reason?: string } {
  const reversed = reversedIds(log);
  return (e) => {
    if (e.id && reversed.has(e.id)) return { ok: false, reason: REVERSED_IN_LOG };
    const plan = revertPlan(e);
    return plan.ok ? { ok: true } : { ok: false, reason: plan.reason };
  };
}

/** The Problems panel: every finding of this composition (or of the whole document), each at the
 *  composition time it plays at where it has one; the log's resolved findings; the questions. */
export function lintRows({ project, comp, compName, issues, absorbTiles, ignores, log, revertPlan, questions }: LintRowsInput): LintResponse {
  const tauStart = new Map<string, number>();
  for (const s of deriveViewSegments(comp, { threshold: 5 })) if (s.type === "kept") tauStart.set(s.tauId, s.outStart);
  // Sequence-clock → comp-time mappers, shared by the global-row jump targets
  // (track-sync, alignment-suspect-gap — spans in sequence time, not tied to a
  // comp tau) and the resolved-log rows below. `seqToComp` is exact (null when
  // the point lies in cut material); `seqToCompClamped` falls back to the
  // nearest kept-tau edge so a span fully inside a cut still jumps to the
  // closest comp position, flagged outside.
  // A comp can play from several sequences, each on its own clock (e.g. an
  // interview plus a solo narration). A sequence-clock row maps through ITS sequence's clips
  // only — never sequences[0] by default (lib/fst/seq-mappers.ts). Single-sequence:
  // every lookup lands on sequences[0], so nothing changes.
  const sm = seqMappers(project, comp.taus);
  /** The sequence a sequence-clock row lives on: its own combined ref (alignment-
   *  suspect-gap), else the sequence of the track it names (track-sync trackA,
   *  tau-tight-seam interloper), else sequences[0] (the old default). */
  const rowSeqRef = (d: { mediaRefId?: string; trackA?: string; interloper?: string }) =>
    sm.seqRefFor({ ref: d.mediaRefId, track: d.trackA ?? d.interloper });
  const mapperFor = sm.forRef;
  /** Comp taus a sequence's seam can be heard through: clips whose ref maps to that
   *  sequence's tracks (an unknown ref is kept, as before). */
  const tausOnSeq = (seqRef: string | undefined) => {
    const names = seqRef ? sm.namesByRef.get(seqRef) : undefined;
    if (!names) return comp.taus;
    return comp.taus.filter((t) => {
      const r = t.audioSegment?.mediaRefId;
      const rn = r ? sm.namesByRef.get(r) : undefined;
      return !rn || [...rn].some((n) => names.has(n));
    });
  };
  // A Problems-panel row (lib/fst/routes.ts LintRow); its raw-clock identity `raw` matches
  // ignores and the resolved log, and leaves with a tau-silence or a tau-crosstalk row only.
  type Row = FindingRow;
  const probeOf = (r: Row) => probeOfRow({ ...r, raw: r.raw });
  // A finding's plain numbers, labelled with the clock LintRow names for each field.
  // Runtime identity: undefined and null pass through untouched.
  const onRef = (t: number | undefined): RefT | undefined => (t === undefined ? t : asRef(t));
  const seqPair = (p: [number, number] | undefined): [SeqT, SeqT] | undefined => (p === undefined || p === null ? p : [asSeq(p[0]), asSeq(p[1])]);
  const rows: Row[] = [];
  const markRows: PanelMarkRow[] = [];
  for (const i of issues) {
    const d = stamped(i);
    // tau-tight-seam is a sequence-prep warning ("a cut here would catch the other
    // speaker"). In a comp it only matters where a cut made it real, so the panel keeps
    // just those (grabs) and the edits right beside one (near-cut); a seam that plays
    // as recorded, is cut cleanly, or isn't in this comp is not something to listen for.
    // The CLI lint still reports them all — that's where spread-tight-seam pads them.
    if (i.rule === "tau-tight-seam" && typeof d.seqTime === "number" && typeof d.seam === "number") {
      const where = tightSeamInComp(tausOnSeq(rowSeqRef(d)), d.seqTime, d.seam);
      if (where !== "grabs" && where !== "near-cut") continue;
    }
    // A finding about the SEQUENCE's track scenes, not this composition. The fold
    // draws the comp, so there is nothing here to look at, and a mapped comp time
    // is at best "near where this is in the episode" (often clamped outside the
    // comp entirely). The CLI still reports them. Delete this when a sequence view
    // exists — see tau-contiguous-split's header.
    if (d.sequenceOnly) continue;
    const tauHit = typeof d.tauId === "string" && tauStart.has(d.tauId);
    // scope: this comp, a different comp (hide), or doc-global (always shown). An
    // ERROR on a tau outside this comp (a per-track scene clip — tau-text-drift on a
    // split track tau) is doc-global: Descript refuses the whole document for it, so
    // hiding it because the comp has no such clip hid 46 real errors on a real episode.
    let scope: "comp" | "other" | "global";
    if (typeof d.compName === "string") scope = d.compName === compName ? "comp" : "other";
    else if (typeof d.tauId === "string") scope = tauHit ? "comp" : i.severity === "error" ? "global" : "other";
    else scope = "global";
    if (scope === "other") continue;
    let compTime =
      typeof d.compTime === "number" ? d.compTime : typeof d.tauId === "string" ? (tauStart.get(d.tauId) ?? null) : null;
    // end of the flagged range (e.g. the silence span); null for point issues
    let compTimeEnd = typeof d.compTimeEnd === "number" ? d.compTimeEnd : null;
    let at = i.at;
    let note = "";
    // tau-tight-seam files `seqTime`: the outgoing phrase end on the SEQUENCE clock (the
    // rule never sees a comp). Map it into this comp, and the row's time with it, so
    // the message, the time column and the jump all name the same spot.
    if (i.rule === "tau-tight-seam" && typeof d.seqTime === "number") {
      const { toCompClamped } = mapperFor(rowSeqRef(d));
      const m = toCompClamped(d.seqTime);
      const me = typeof d.seam === "number" ? toCompClamped(plus(d.seqTime, Math.max(0, d.seam))) : null;
      compTime = m ? m.compTime : null;
      compTimeEnd = m && me && me.compTime > m.compTime ? me.compTime : null;
      if (m && at?.clock === "seq") at = placedIn(at, m.compTime);
    }
    // Global rows (track-sync, alignment-suspect-gap) carry a sequence-clock
    // span but no comp tau — map it into this comp, so the panel can jump to it and its
    // message says the composition's time. A stretch is placed where any of it plays. One
    // that is not in this comp keeps its sequence time and jumps to the nearest point.
    if (compTime == null && scope === "global" && typeof d.seqStart === "number") {
      const { stretchToComp, toCompClamped } = mapperFor(rowSeqRef(d));
      const s0 = asSeq(d.seqStart);
      const placed = typeof d.seqEnd === "number" ? stretchToComp(s0, asSeq(d.seqEnd)) : null;
      const m = placed ? { compTime: placed.start, outside: false } : toCompClamped(s0);
      if (m) {
        compTime = m.compTime;
        if (placed && placed.end > placed.start) compTimeEnd = placed.end;
        if (m.outside) note = " (outside comp — nearest point)";
        else if (at?.clock === "seq") at = placedIn(at, m.compTime, placed?.end);
      }
    }
    rows.push({
      rule: i.rule,
      severity: i.severity,
      message: findingText({ at, message: i.message }) + note,
      said: i.message + note,
      at,
      compTime: compTime === null ? null : asComp(compTime),
      compTimeEnd: compTimeEnd === null ? null : asComp(compTimeEnd),
      scope,
      category: d.category,
      otherTalking: d.otherTalking, // tau-filler: someone is talking over it (silence only)
      redact: d.redact,
      // on the clock spanClock names (track or the clip's ref)
      srcStart: onRef(d.srcStart),
      srcEnd: onRef(d.srcEnd),
      spanClock: d.spanClock,
      spanSeq: seqPair(d.spanSeq),
      // raw word-run span (tau-filler) — the stable veto identity the client
      // echoes back on /ignore; srcStart/srcEnd stay the cut span (legacy key)
      runStart: onRef(d.runStart),
      runEnd: onRef(d.runEnd),
      // clip-ref-clock cut span (tau-filler) — what /edit/cut takes; srcStart
      // stays the RAW label span (the ignore key / fixture identity)
      seqStart: onRef(d.seqStart),
      seqEnd: onRef(d.seqEnd),
      speaker: d.speaker,
      text: d.text,
      conf: d.conf,
      confWhy: d.confWhy,
      // per-speaker redact offers (tau-crosstalk; tau-cut-sound's mute of the other
      // speaker's sound) — spans on each track's own source clock
      mutes: d.mutes?.map((m) => ({ ...m, seq: seqPair(m.seq) })),
      // per-direction de-overlap offers (tau-crosstalk) — d = seconds injected
      spreads: d.spreads,
      // a ready-made trim that fixes the row (tau-suspect-seam: out to the breath;
      // tau-cut-sound: to the word boundary, the quiet or the dip) — the body /edit/trim
      // takes, plus its size and reason
      moveEdge: d.moveEdge,
      // tau-cut-sound, the other speaker's sound at a cut: the spread that takes it out
      // (the client follows a clip start that sat in the turn onto the moved speaker)
      spreadOut: d.spreadOut,
      // tau-tight-seam only: what those offers were priced with; the button sends them
      // back. Narrowed on the rule — tau-suspect-seam has a `gap` that means something else.
      ...(i.rule === "tau-tight-seam" ? { overlap: i.data.overlap, gap: i.data.gap } : {}),
      // turn shape (tau-crosstalk): floor-switch | yield | interjection
      turn: d.turn,
      turnSub: d.turnSub,
      // who plays first in the turn direction (holder, or the finishing speaker) —
      // the spread the batch would apply; the client marks that button
      turnFirst: d.turn && d.holder && d.interloper ? turnDirection(d.turnSub, d.holder, d.interloper).first : undefined,
      headTauId: d.headTauId,   // tau-contiguous-split's merge button payload
      durationS: d.durationS,   // tau-suspect-sliver's Remove-button label
      tauId: d.tauId,           // the finding's own clip — lets an action re-resolve its LIVE span
      refId: d.refId,           // that clip's mediaRefId — the clock seqStart/seqEnd live on (tau-filler)
      cutDb: d.cutDb,           // tau-cut-sound's level at the cut
      cutEdge: i.rule === "tau-cut-sound" ? i.data.kind : undefined, // …and which edge of the clip it is
      seamGap: d.seamGap,       // tau-cut-sound's Close-seam offer (absent = not closable)
      seamEdge: d.seamEdge,
      seamFrom: d.seamFrom,
      seamTo: d.seamTo,
      refused: d.refused,       // tau-cut-sound: why the fixes it could not offer were refused
      savedS: d.savedS,         // tau-silence: the Trim button's label + the batch total
      silenceKind: d.silenceKind,
      ...(() => {
        if (i.rule !== "tau-suspect-sliver" || !d.tauId || d.compName !== compName) return {};
        const plan = planSliver(comp.taus, d.tauId, absorbTiles, i.data);
        return { pause: i.data.pause, ...(plan ? { absorb: plan.absorb, sliverAction: plan.action, sliverWhy: plan.why } : {}) };
      })(),
      raw: d.raw,
    });
  }
  for (const r of rows) r.tier = findingTier(r);
  // Mark findings the editor dismissed (persisted per project in .fst-ignores/).
  // Marked, not dropped — the panel hides them behind an "ignored" chip so they
  // stay reviewable/un-ignorable in the UI.
  let ignoredCount = 0;
  for (const r of rows) {
    const probe = probeOf(r);
    const hit = probe ? ignores.find((e) => sameFinding(e, probe)) : undefined;
    r.ignored = !!hit;
    if (hit?.at) r.ignoredAt = hit.at; // when the dismissal was recorded — the "by time" sort key (slice 1)
    if (r.ignored) ignoredCount++;
  }
  // The resolved log (edits that cleared findings), as jumpable greyed rows
  // behind a "resolved" chip. An entry matching a currently-OPEN finding is
  // hidden — that's an undone resolve, and the open row is the truth. Jump
  // times come from mapping the raw span through the CURRENT clocks (spread-
  // proof); a redact silences its span (raw→seq nulls), so fall back to the
  // sequence span recorded at resolve time (redact preserves length, so it
  // still points at the right place).
  {
    const clocks = sceneClocks(project);
    // One greyed marker per PLACE, not one per re-resolution. Resolving the same finding
    // again (resolve → undo → resolve) writes a second row, correctly — the log is
    // append-only and both edits happened. Collapsing that is a rendering concern and
    // this is where it belongs; it used to be done by DELETING the older row inside
    // addResolved, which also deleted revert rows and 38 of 40 fixture runs' rows (see
    // the append-only note in lib/fst/resolved.ts). The loop runs newest-first, so the
    // newest row wins — the same row "latest op/date wins" used to keep.
    const shown: FindingId[] = [];
    const verdict = revertVerdicts(log, revertPlan);
    for (const e of [...log].reverse()) {
      if (!isResolvedEntry(e)) continue; // manual action rows are History's (slice 2), not the resolved chip's
      if (!e.id) continue; // pre-slice-0 entries: going-forward only (owner call, 2026-07-18)
      if (e.comp && e.comp !== compName) continue; // comp-tagged rows stay in their comp
      if (rows.some((r) => {
        const probe = r.resolved ? null : probeOf(r);
        return probe !== null && sameFinding(e, probe);
      })) continue;
      if (shown.some((k) => sameFinding(k, e))) continue; // an older resolve of the same finding — the newest one is already drawn
      shown.push(e);
      // Where the marker goes now. The entry's place on a track's own clock (which no
      // edit moves) mapped through today's clocks; only an entry with no such place
      // falls back to the sequence time it recorded, read on its speaker's sequence.
      const clock = spanClockOfRule(e.rule);
      let ct0: CompT | null = null;
      let ct1: CompT | null = null;
      for (const [name, [r0, r1]] of rawEntries(durableSpans(e) ?? {})) {
        // A persisted entry can name a track absent from the CURRENT clocks (renamed /
        // removed since it was recorded): skip it rather than guess.
        const segs = clocks.get(name);
        if (!segs) continue;
        const m0 = trackToSeq(segs, r0);
        const m1 = trackToSeq(segs, r1);
        if (m0 == null || m1 == null || m1 <= m0) continue;
        const { toComp } = sm.forTrack(name);
        ct0 = toComp(m0);
        ct1 = toComp(m1);
        break;
      }
      // The exact span no longer plays (a trim moved the clip edge past it, say): the
      // nearest played material on that track, the same probe History's jump uses.
      if (ct0 == null) {
        for (const [name, [r0, r1]] of rawEntries(durableSpans(e) ?? {})) {
          ct0 = rawSpanToComp(clocks, name, sm.forTrack(name).toComp, r0, r1);
          if (ct0 != null) break;
        }
      }
      const recorded = ct0 == null ? recordedSeqSpan(e) : null;
      if (recorded) {
        const { toComp } = sm.forTrack(e.speaker);
        ct0 = toComp(recorded[0]);
        ct1 = toComp(recorded[1]);
      }
      rows.push({
        rule: currentRule(e.rule),
        category: storedCategory(e),
        severity: "warn",
        message: resolvedText(e, ct0),
        said: e.said,
        ...(ct0 !== null ? { at: atComp(ct0) } : {}),
        compTime: ct0,
        compTimeEnd: ct0 != null && ct1 != null && ct1 > ct0 ? ct1 : null,
        scope: "comp",
        srcStart: e.s0, // as recorded, on `clock` — a place in the comp is compTime's job
        srcEnd: e.s1,
        spanClock: clock,
        speaker: e.speaker,
        resolved: true,
        resolvedOp: e.op,
        resolvedAt: e.at,
        entryId: e.id,
        revert: verdict(e),
      });
    }
  }
  // Questions (lib/fst/marks.ts). An item anchored to a finding rides ON that finding's
  // row (`questions`), matched the way an ignore is (sameFinding, raw-clock aware), so
  // the owner answers where the play / audition / fix buttons already are; an open row
  // wins over a resolved one at the same place. An item with a track point and no row
  // to sit on gets a row of its own, rule `mark-<set>`, wherever the point plays in
  // this comp. Only on ?marks=1 (the viewer asks; scripts reading /lint for findings
  // never see them).
  const qSummary: QuestionSetSummary[] = [];
  if (questions) {
    const mclocks = sceneClocks(project);
    const probes = rows.map((r) => ({ r, p: probeOf(r) }));
    for (const { set: ms, answers: fb } of questions) {
      const sum: QuestionSetSummary = { set: ms.set, title: ms.title, ask: ms.ask, items: ms.marks.length, answered: 0, placed: 0 };
      qSummary.push(sum);
      for (const m of ms.marks) {
        if (isAnswered(fb[m.id])) sum.answered++;
        const q = rowQuestion(ms, m, fb[m.id]);
        if (m.finding) {
          const f = { ...m.finding, rule: m.finding.rule as RuleName };
          const hits = probes.filter((x) => x.p && sameFinding(f, x.p));
          const host = hits.find((x) => !x.r.resolved) ?? hits[0];
          if (host) {
            (host.r.questions ??= []).push(q);
            sum.placed++;
            continue;
          }
        }
        if (!isPointMark(m)) continue; // its finding is gone and it has no place of its own
        const pm: PointMark = m;
        const segs = mclocks.get(pm.track);
        if (!segs) continue; // a mark on a track this project no longer has: nowhere to put it
        const toComp = sm.forTrack(pm.track).toComp;
        // a mark is in the comp if ANY of its start / middle / end plays there (a range
        // can straddle a cut); the row spans whatever part does
        const mEnd = pm.end ?? pm.start;
        const pts = [pm.start, between(pm.start, mEnd), mEnd]
          .map((t) => trackToSeq(segs, t))
          .filter((q): q is SeqT => q != null && toComp(q) != null);
        const c0 = pts.length ? toComp(pts[0]) : null;
        if (c0 == null) continue;
        const q0 = pts[0];
        const q1 = pts[pts.length - 1];
        const c1 = toComp(q1);
        sum.placed++;
        markRows.push({
          rule: `mark-${ms.set}`,
          severity: "warn",
          message: `${m.text} (${pm.track})${m.finding ? " — its finding is gone" : ""}`,
          compTime: c0,
          compTimeEnd: c1 != null && c1 > c0 ? c1 : null,
          scope: "comp",
          srcStart: q0,
          srcEnd: later(q1, q0),
          spanClock: "seq",
          speaker: pm.track,
          text: m.text,
          tier: "check",
          mark: q,
          questions: [q],
        });
      }
    }
  }
  // comp issues by comp-time, doc-global last
  // Matching-only: dropped to keep the payload lean, except where the row's button sends it back.
  for (const r of rows) if (r.rule !== "tau-silence" && r.rule !== "tau-crosstalk") delete r.raw;
  const all: LintRow[] = [...rows, ...markRows];
  const rank = (r: LintRow) => (r.scope === "global" ? 1 : 0);
  all.sort((a, b) => rank(a) - rank(b) || (a.compTime ?? 1e9) - (b.compTime ?? 1e9));
  return {
    comp: compName,
    count: rows.filter((r) => !r.resolved).length - ignoredCount,
    ignored: ignoredCount,
    issues: all,
    ...(questions ? { questions: qSummary } : {}),
  };
}

/** The History list: every action-log entry (lint-driven and manual) and every ignore, newest
 *  first, provenance per row. */
export function historyRows({ project, comp, compName, log, ignores, revertPlan }: PanelInput): HistoryRow[] {
  // One mapper per sequence (lib/fst/seq-mappers.ts): a comp playing from two
  // sequences must map a time through the clips of the sequence it was
  // taken on, never sequences[0] by default.
  const sm = seqMappers(project, comp.taus);
  const clocks = sceneClocks(project);
  // A recorded raw/source span → today's comp time (spread-proof, probes outward
  // from a silenced gap), via the comp clips of THAT track's sequence.
  const rawJump = (name: TrackName, r0: TrackT, r1 = r0): CompT | null =>
    rawSpanToComp(clocks, name, sm.forTrack(name).toComp, r0, r1);
  // A recorded sequence time with no track source: the named speaker's sequence.
  const seqJump = (t: SeqT, speaker?: string): CompT | null => sm.forTrack(speaker).toComp(t);
  // A recorded finding (resolved row, ignore): by its place on a track's own clock when
  // it has one; its recorded sequence time only for a sequence-clock rule without.
  const findingJump = (f: FindingId): CompT | null => {
    for (const [name, [r0, r1]] of rawEntries(durableSpans(f) ?? {})) {
      const ct = rawJump(name, r0, r1);
      if (ct != null) return ct;
    }
    const recorded = recordedSeqSpan(f);
    return recorded ? seqJump(recorded[0], f.speaker) : null;
  };
  // A spread inserts silence and removes nothing, so it has no `applied` lane to
  // jump from. Locate its live spacer instead (drift-proof; also covers legacy
  // rows recorded before spreads carried a jumpable s0) → today's comp time.
  const spreadJump = (e: { spread?: SpreadRecord }): CompT | null => {
    if (!e.spread) return null;
    const p = spreadSeqPos(project, e.spread);
    return p == null ? null : (sm.forTrack(e.spread.first).toComp(p) ?? null);
  };
  const rows: HistoryRow[] = [];
  const verdict = revertVerdicts(log, revertPlan);
  for (const e of log) {
    // Going-forward only: entries recorded before slice 0 (no id) have no
    // applied data — every affordance on them is dead weight, so they don't
    // list at all (owner call, 2026-07-18). Comp-tagged rows list only under
    // their own comp; comp-less rows (track-level ops) belong to every comp.
    if (!e.id) continue;
    if (!listedInComp(e, compName)) continue;
    const revert = verdict(e);
    if (isResolvedEntry(e)) {
      let compTime = spreadJump(e); // a spread-resolved row jumps by its live spacer
      if (compTime == null) compTime = findingJump(e);
      rows.push({ at: e.at, op: e.op, kind: "resolve", rule: e.rule, speaker: e.speaker, message: resolvedText(e, compTime), compTime, entryId: e.id, revert, s0: e.s0, s1: e.s1, run: e.run });
    } else {
      const lanes = e.applied ?? [];
      const secs = lanes.reduce((s, l) => s + playedLen(l.bands.reduce((x, b) => x + (b[1] - b[0]), 0), l.clip?.audioSegment?.speed), 0);
      let compTime: CompT | null = spreadJump(e); // legacy spread rows: jump by spacer, not lanes
      for (const l of lanes) {
        if (compTime != null) break;
        const b = l.bands[0];
        if (!b) continue;
        // A source-anchored cut jumps via its raw span (drift-proof, like a track lane);
        // otherwise a comp lane maps its sequence band, a track lane its raw band.
        const sb = l.src?.bands[0];
        compTime = l.src && sb
          ? rawJump(l.src.track, sb[0], sb[1])
          : sm.asSeqRef(l.refId)
            ? (sm.forRef(l.refId).toComp(refAsSeq(b[0])) ?? sm.forRef(l.refId).toComp(plus(refAsSeq(b[0]), -0.25)))
            : l.track
              ? rawJump(l.track, refAsTrack(b[0]), refAsTrack(b[1])) // a track lane's bands are on its own clock
              : null;
        if (compTime != null) break;
      }
      const kinds = [...new Set(lanes.map((l) => l.kind))].join("+");
      const who = lanes.find((l) => l.track)?.track;
      const desc = lanes.length > 0 ? `${e.op} — ${kinds} ${secs.toFixed(2)}s${who ? ` (${who})` : ""}` : e.op;
      rows.push({ at: e.at, op: e.op, kind: "manual", message: desc, compTime, entryId: e.id, revert, seconds: secs });
    }
  }
  for (const ig of ignores) {
    // Comp-stamped ignores list under their working comp; unstamped (older)
    // ones list only where their finding actually MAPS — a row that refers to
    // material this comp doesn't play, and can't jump anywhere, is pure noise.
    if (ig.comp && ig.comp !== compName) continue;
    const compTime = findingJump(ig);
    if (!ig.comp && compTime == null) continue;
    rows.push({ at: ig.at ?? "", op: "ignore", kind: "ignore", rule: ig.rule, speaker: ig.speaker, message: "ignored: " + (ig.text ?? ig.rule), compTime, s0: ig.s0, s1: ig.s1, run: ig.run });
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // newest first
  return rows;
}
