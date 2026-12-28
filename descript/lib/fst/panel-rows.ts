/**
 * panel-rows.ts — the rows of the editor's two lists: the Problems panel (`/lint`) and History
 * (`/history`), worked out from what the server has in hand.
 *
 * Pure: the project, the findings, the action log, the ignores and the question sets come in, the
 * reply goes out. Reading those files, scoping the log over sequence twins, and keeping the reply
 * (reply-cache.ts) are cli/fst/read-routes.ts's.
 */

import { compClocks, sceneClocks } from "../audio/track-clock.js";
import { asComp, asRef, asSeq, later, playedLen, plus, refAsSeq, refAsTrack, type CompT, type RefT, type SeqT, type TrackT } from "../clock-types.js";
import type { SeqRefId, TrackName } from "../id-types.js";
import { compPlaces, type Stretch } from "../coordinate-clock.js";
import type { Edit } from "../store/types.js";
import { goTo, heard, type Clocks, type Place } from "../place.js";
import { atComp, findingText, placedIn } from "../lint/finding-time.js";
import { seqSpan, spanAs, spanClockOfRule, type NoSpan, type SeqSpan } from "../lint/finding-span.js";
import { setIgnored } from "./row-state.js";
import { currentRule, storedCategory, type RuleName } from "../lint/rule-names.js";
import { aboutOf, scopeIn } from "../lint/subject.js";
import type { Issue } from "../lint/types.js";
import { spreadSeqPos, type SpreadRecord } from "../spread-edits.js";
import { tightSeamInComp } from "../tight-seam-in-comp.js";
import { turnDirection } from "../turn-direction.js";
import type { ResolvedComposition, ResolvedProject } from "../types.js";
import type { LabelsByRef } from "../label-lift.js";
import { groupBy } from "../maps.js";
import { deriveViewSegments } from "./derive-segments.js";
import { durableSpans, probeOfRow, recordedSeqSpan, sameFinding, stamped, type FindingId, type FindingProbe } from "./finding-id.js";
import { sequenceOfFinding } from "./finding-stamp.js";
import type { IgnoreEntry } from "./ignores.js";
import { isAnswered, isPointMark, rowQuestion, type MarkSet, type PointMark, type readFeedback } from "./marks.js";
import { isResolvedEntry, listedInComp, resolvedText, reversalOf, reversedIds, REVERSED_IN_LOG, type ActionEntry } from "./resolved.js";
import type { RevertPlan } from "./revert.js";
import type { FindingRow, HistoryRow, LintResponse, LintRow, PanelMarkRow, QuestionSetSummary } from "./routes.js";
import { batchesOf } from "./history-runs.js";
import { seqMappers, type SeqMappers } from "./seq-mappers.js";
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
   *  combined audio silent here", which is `Tiling.combine`'s answer (silent only
   *  where every track that plays is). Per-track refs are keyed too, for the duplicate-audio-tracks
   *  case where comp taus cite a track directly. The lift is not free: empty when no finding is a
   *  sliver. */
  absorbTiles: LabelsByRef;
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
    if (e.id && reversed.has(e.id)) return { ok: false, reason: REVERSED_IN_LOG, undone: true };
    const plan = revertPlan(e);
    return plan.ok ? { ok: true } : { ok: false, reason: plan.reason };
  };
}

/** Where a recorded finding (a log row, a dismissal) is heard in the composition now. One recorded before
 *  places were has only the sequence time of that day, read on its speaker's sequence. One whose place is
 *  known never falls back on that time: after a cut round it, it is not in the composition. */
function recordedOn(clocks: Clocks<CompT>, sm: SeqMappers): (f: FindingId) => Stretch<CompT> | null {
  return (f) => {
    const place = durableSpans(f);
    if (place) return goTo(clocks, place);
    const was = recordedSeqSpan(f), { toComp } = sm.on({ speaker: f.speaker });
    const start = was && toComp(was[0]);
    return was && start !== null ? { start, end: later(start, toComp(was[1]) ?? start) } : null;
  };
}

const pushTo = <K, V>(by: Map<K, V[]>, key: K, v: V): void => {
  const had = by.get(key);
  if (had) had.push(v);
  else by.set(key, [v]);
};

/** The Problems panel: every finding of this composition (or of the whole document), each at the
 *  composition time it plays at where it has one; the log's resolved findings; the questions. */
export function lintRows({ project, comp, compName, issues, absorbTiles, ignores, log, revertPlan, questions }: LintRowsInput): Omit<LintResponse, "head" | "notRun"> {
  const tauStart = new Map<string, number>();
  for (const s of deriveViewSegments(comp, { threshold: 5 })) if (s.type === "kept") tauStart.set(s.tauId, s.outStart);
  // Sequence-clock → comp-time mappers, shared by the global-row jump targets
  // (track-sync, alignment-suspect-gap — spans in sequence time, not tied to a
  // comp tau) and the resolved-log rows below. `seqToComp` is exact (null when
  // the point lies in cut material); `seqToCompClamped` falls back to the
  // nearest kept-tau edge so a span fully inside a cut still jumps to the
  // closest comp position, flagged outside.
  // A comp can play from several sequences, each on its own clock: a row maps through the clips
  // of the one it is on.
  const sm = seqMappers(project, comp.taus);
  /** The clips a sequence's seam can be heard through: those that play it or one of its tracks. */
  const tausOnSeq = (seq: SeqRefId | null) =>
    comp.taus.filter((t) => t.audioSegment?.mediaRefId !== undefined && sm.sequences.of({ refId: t.audioSegment.mediaRefId }) === seq);
  const seqOf = (i: Issue) => sequenceOfFinding(sm.sequences, i);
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
      const where = tightSeamInComp(tausOnSeq(seqOf(i)), d.seqTime, d.seam);
      if (where !== "grabs" && where !== "near-cut") continue;
    }
    const scope = scopeIn(i.subject, comp.composition.id, i.severity);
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
      const { toCompClamped } = sm.in(seqOf(i));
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
      const { stretchToComp, toCompClamped } = sm.in(seqOf(i));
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
      about: aboutOf(i),
      at,
      compTime: compTime === null ? null : asComp(compTime),
      compTimeEnd: compTimeEnd === null ? null : asComp(compTimeEnd),
      scope,
      category: d.category,
      otherTalking: d.otherTalking, // tau-filler: someone is talking over it (silence only)
      quiet: d.quiet, // tau-filler: where a mute of it starts and ends
      noQuiet: d.noQuiet,
      shortQuiet: d.shortQuiet,
      redact: d.redact,
      ...spanAs(i.rule, d.srcStart, d.srcEnd, d.spanClock),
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
      runWords: d.runWords,
      headTauId: d.headTauId,   // tau-contiguous-split's merge button payload
      durationS: d.durationS,   // tau-suspect-sliver's Remove-button label
      tauId: d.tauId,           // the finding's own clip — lets an action re-resolve its LIVE span
      refId: d.refId,           // that clip's mediaRefId — the clock seqStart/seqEnd live on (tau-filler)
      addedGap: d.addedGap,     // tau-room-hole: a pause put in, which has a tier of its own
      cutDb: d.cutDb,           // tau-cut-sound's level at the cut
      cutEdge: i.rule === "tau-cut-sound" ? i.data.kind : undefined, // …and which edge of the clip it is
      seamGap: d.seamGap,       // tau-cut-sound's Close-seam offer (absent = not closable)
      seamEdge: d.seamEdge,
      seamFrom: d.seamFrom,
      seamTo: d.seamTo,
      seamWords: d.seamWords,
      refused: d.refused,       // tau-cut-sound: why the fixes it could not offer were refused
      savedS: d.savedS,         // tau-silence: the Trim button's label + the batch total
      silenceKind: d.silenceKind,
      ...(() => {
        if (i.rule !== "tau-suspect-sliver" || !d.tauId || scope !== "comp") return {};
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
  // Only findings of one rule can be the same (sameFinding), so each list is searched by rule: the log and the
  // dismissals run to thousands, and every one against every row took most of a minute.
  let ignoredCount = 0;
  const ignoresOf = groupBy(ignores, (e) => currentRule(e.rule));
  const openOf = new Map<RuleName, FindingProbe[]>();
  for (const r of rows) {
    const probe = probeOf(r);
    if (probe) pushTo(openOf, currentRule(probe.rule), probe);
    const hit = probe ? ignoresOf.get(currentRule(probe.rule))?.find((e) => sameFinding(e, probe)) : undefined;
    setIgnored(r, !!hit, hit?.at); // when the dismissal was recorded — the "by time" sort key (slice 1)
    if (hit) ignoredCount++;
  }
  // The resolved log (edits that cleared findings), as jumpable greyed rows
  // behind a "resolved" chip. An entry matching a currently-OPEN finding is
  // hidden — that's an undone resolve, and the open row is the truth. Each is shown
  // where its place is heard now (lib/place.ts).
  const clocks = compClocks(project, comp), whereNow = recordedOn(clocks, sm);
  {
    // One greyed marker per PLACE, not one per re-resolution. Resolving the same finding
    // again (resolve → undo → resolve) writes a second row, correctly — the log is
    // append-only and both edits happened. Collapsing that is a rendering concern and
    // this is where it belongs; it used to be done by DELETING the older row inside
    // addResolved, which also deleted revert rows and 38 of 40 fixture runs' rows (see
    // the append-only note in lib/fst/resolved.ts). The loop runs newest-first, so the
    // newest row wins — the same row "latest op/date wins" used to keep.
    const shown = new Map<RuleName, FindingProbe[]>();
    const verdict = revertVerdicts(log, revertPlan);
    for (const e of [...log].reverse()) {
      if (!isResolvedEntry(e)) continue; // manual action rows are History's (slice 2), not the resolved chip's
      if (!e.id) continue; // pre-slice-0 entries: going-forward only (owner call, 2026-07-18)
      if (e.comp && e.comp !== compName) continue; // comp-tagged rows stay in their comp
      const rule = currentRule(e.rule);
      if (openOf.get(rule)?.some((probe) => sameFinding(e, probe))) continue;
      if (shown.get(rule)?.some((k) => sameFinding(k, e))) continue; // an older resolve of the same finding — the newest one is already drawn
      pushTo(shown, rule, e);
      const on = whereNow(e);
      rows.push({
        rule,
        category: storedCategory(e),
        severity: "warn",
        message: resolvedText(e, on?.start ?? null),
        said: e.said,
        ...(on ? { at: atComp(on.start) } : {}),
        compTime: on?.start ?? null,
        compTimeEnd: on && on.end > on.start ? on.end : null,
        scope: "comp",
        ...spanAs(e.rule, e.s0, e.s1), // as recorded — a place in the comp is compTime's job
        raw: spanClockOfRule(e.rule) === "seq" ? e.raw : undefined,
        cutEdge: e.cutEdge,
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
        const place: Place = { [pm.track]: [pm.start, pm.end ?? pm.start] };
        const [on] = heard(clocks, place);
        if (!on) continue; // cut from this comp, or on a track the project no longer has
        const [mix] = heard(sceneClocks(project), place);
        const span: SeqSpan | NoSpan = mix ? seqSpan(mix.start, mix.end) : {}; // what the keys that play one track read
        sum.placed++;
        markRows.push({
          rule: `mark-${ms.set}`,
          severity: "warn",
          message: `${m.text} (${pm.track})${m.finding ? " — its finding is gone" : ""}`,
          compTime: on.start,
          compTimeEnd: on.end > on.start ? on.end : null,
          scope: "comp",
          ...span,
          raw: place,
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

/** The ids of what a swap of parts takes out of a list, or changes in one. */
const clipsIn = (parts: Extract<Edit, { type: "swapParts" }>["parts"]): string[] =>
  parts.flatMap((p) => [...p.at, ...("out" in p ? p.out : [])].flatMap((k) => (typeof k === "object" && k !== null && "id" in k && typeof k.id === "string" ? [k.id] : [])));

/** The History list: every action-log entry (lint-driven and manual) and every ignore, newest
 *  first, provenance per row. */
export function historyRows({ project, comp, compName, log, ignores, revertPlan }: PanelInput): HistoryRow[] {
  const sm = seqMappers(project, comp.taus);
  const clocks = compClocks(project, comp), whereNow = recordedOn(clocks, sm);
  const placeJump = (track: TrackName, [t0, t1]: [TrackT, TrackT]): CompT | null => goTo(clocks, { [track]: [t0, t1] })?.start ?? null;
  // A spread inserts silence and removes nothing, so it has no `applied` lane to
  // jump from. Locate its live spacer instead (drift-proof; also covers legacy
  // rows recorded before spreads carried a jumpable s0) → today's comp time.
  const spreadJump = (e: { spread?: SpreadRecord }): CompT | null => {
    if (!e.spread) return null;
    const p = spreadSeqPos(project, e.spread);
    return p == null ? null : (sm.on({ speaker: e.spread.first }).toComp(p) ?? null);
  };
  // A space or a split changes no stretch of a recording. Its row names the clips its undo changes, and is where
  // the first of them still in the composition is.
  const places = compPlaces(comp.taus);
  const clipJump = (e: ActionEntry): CompT | null => {
    const by = reversalOf(e);
    if (by.by !== "edits") return null;
    const ids = new Set(by.edits.flatMap((x) => x.type === "swapParts" ? clipsIn(x.parts)
      : x.type === "replaceTau" ? [x.tauId] : x.type === "insertTaus" ? [x.beforeTauId ?? x.afterTauId] : []));
    return places.find((p) => ids.has(p.tau.id))?.start ?? null;
  };
  const rows: HistoryRow[] = [];
  const verdict = revertVerdicts(log, revertPlan), batches = batchesOf(log);
  for (const e of log) {
    // Going-forward only: entries recorded before slice 0 (no id) have no
    // applied data — every affordance on them is dead weight, so they don't
    // list at all (owner call, 2026-07-18). Comp-tagged rows list only under
    // their own comp; comp-less rows (track-level ops) belong to every comp.
    if (!e.id) continue;
    if (!listedInComp(e, compName)) continue;
    const revert = verdict(e), run = e.runStamp && batches.get(e.runStamp.id), batch = run && { batch: run };
    if (isResolvedEntry(e)) {
      let compTime = spreadJump(e); // a spread-resolved row jumps by its live spacer
      if (compTime == null) compTime = whereNow(e)?.start ?? null;
      rows.push({ at: e.at, op: e.op, kind: "resolve", rule: e.rule, speaker: e.speaker, message: [resolvedText(e, compTime), ...(e.mended ?? [])].join(" · also: "), compTime, entryId: e.id, revert, s0: e.s0, s1: e.s1, run: e.run, ...batch });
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
          ? placeJump(l.src.track, sb)
          : sm.sequences.asSequence(l.refId)
            ? (sm.on(l).toComp(refAsSeq(b[0])) ?? sm.on(l).toComp(plus(refAsSeq(b[0]), -0.25)))
            : l.track
              ? placeJump(l.track, [refAsTrack(b[0]), refAsTrack(b[1])]) // a track lane's bands are on its own clock
              : null;
        if (compTime != null) break;
      }
      if (lanes.length === 0) compTime ??= clipJump(e);
      const kinds = [...new Set(lanes.map((l) => l.kind))].join("+");
      const who = lanes.find((l) => l.track)?.track;
      const done = lanes.length > 0 ? `${e.op} — ${kinds} ${secs.toFixed(2)}s${who ? ` (${who})` : ""}` : e.op;
      const desc = [done, ...(e.mended ?? [])].join(" · also: ");
      rows.push({ at: e.at, op: e.op, kind: "manual", message: desc, compTime, entryId: e.id, revert, seconds: secs, ...batch });
    }
  }
  for (const ig of ignores) {
    // Comp-stamped ignores list under their working comp; unstamped (older)
    // ones list only where their finding actually MAPS — a row that refers to
    // material this comp doesn't play, and can't jump anywhere, is pure noise.
    if (ig.comp && ig.comp !== compName) continue;
    const compTime = whereNow(ig)?.start ?? null;
    if (!ig.comp && compTime == null) continue;
    rows.push({ at: ig.at ?? "", op: "ignore", kind: "ignore", rule: ig.rule, speaker: ig.speaker, message: "ignored: " + (ig.text ?? ig.rule), compTime, s0: ig.s0, s1: ig.s1, run: ig.run, cutEdge: ig.cutEdge, raw: ig.raw });
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // newest first
  return rows;
}
