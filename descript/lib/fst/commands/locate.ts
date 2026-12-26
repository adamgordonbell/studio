/**
 * commands/locate.ts — where a command's tape is on this document, and the edits that do it there.
 *
 *   in      a project, a deed, and the History rows of the commands already made on it (for a revert)
 *   out     found once, with its edits; or already so; or a conflict, with the reason
 *   owns    what counts as found: ALL of the tape, on every track, in one place, with nothing else in it. A
 *           place that is only near, or one of two alike, is a conflict: a guess would change other audio
 *   not     how an edit is made: each goes through the builder of today's write (lib/fst/edits.ts,
 *           lib/fst/editor-revert.ts), which can refuse it too
 */
import { plus, refAsSeq, type CompT, type RefT } from "../../clock-types.js";
import { AT_EDGE, SAME, compSlots, outEnd, outOf, type CompSeg } from "../../coordinate-clock.js";
import { asTrackName, trackById } from "../../id-types.js";
import { cname } from "../../pick-comp.js";
import type { Edit } from "../../store/types.js";
import { isAudioTau, type AudioTau, type ResolvedComposition, type ResolvedProject } from "../../types.js";
import { Refused } from "../../refused.js";
import type { AppliedLane } from "../action-log.js";
import { renderFormattedWords } from "../../text/formatted-word.js";
import { sliceFormattedWords } from "../../text/resolve-formatted-words.js";
import { wordKeys } from "../../word-key.js";
import { computeEditorRevert } from "../editor-revert.js";
import { MIN_TRIM_DUR, buildCompRangeDeleteEdits, buildCompTrimEdit, buildFillerCutEdit, buildTrackRedactBatchEdits, buildTrackRestoreEdit } from "../edits.js";
import { buildActionRow, reversedIds, type ActionEntry } from "../resolved.js";
import { computeRevert } from "../revert.js";
import { laneComp, laneTrack } from "../lane-home.js";
import type { Command, CommandId, Deed, Run } from "./command.js";
import { TOL, findTape, laneOf, lanesOf, partsIn, tapeBetween, tapesMeet, type Band, type Lane, type Span, type Tape } from "./tape.js";

export type Clip = AudioTau;
/** What a command left when it was made: its History row, and the tape under each band the row has in a
 *  composition (`tapesOf`), which the row holds as sequence times. */
export interface Trace { row: ActionEntry; tapes: readonly (readonly Tape[])[] }
/** Each command's, in the order they were made. */
export type Rows = ReadonlyMap<CommandId, Trace>;
export type Located =
  /** `rowEdits`: what its History row is made from, where that is less than `edits` (editor-revert.ts) */
  | { is: "once"; edits: Edit[]; rowEdits: Edit[]; reverses?: ActionEntry }
  | { is: "done" }
  | { is: "conflict"; why: string };
const AGAIN = "the composition plays this more than once, and which was meant can no longer be told";
const conflict = (why: string) => ({ is: "conflict", why }) as const;
const DONE = { is: "done" } as const;
/** An edit moves its edge rather than leave a piece shorter than a frame. Where a clip ends that near only on
 *  this document, the builder would take up to a frame more, or less, than was asked, and not say so. */
const HAIR = "a clip now begins or ends less than a frame from an edge of it, and it would take a hair more than was asked";
const isHair = (left: number): boolean => left > TOL && left < MIN_TRIM_DUR - TOL;
const once = (edits: Edit[]): Located => ({ is: "once", edits, rowEdits: edits });

export function locate(project: ResolvedProject, does: Command["does"], rows: Rows): Located {
  try {
    return find(project, does, rows);
  } catch (e) {
    return conflict((e as Error).message); // the builder refuses it here
  }
}

function find(project: ResolvedProject, does: Deed, rows: Rows): Located {
  switch (does.kind) {
    case "cut":
    case "delete-range": return onComp(project, does.comp, (comp) => take(project, comp, does.runs));
    case "trim": return onComp(project, does.comp, (comp) => (does.way === "in" ? trimIn(project, comp, does) : trimOut(project, comp, does)));
    case "silence": return onTrack(project, does.track, (lane, ref) => silence(project, lane, ref, does.bands));
    case "restore": return onTrack(project, does.track, (lane, ref) => restore(project, lane, ref, does.bands));
    case "revert": return revert(project, does, rows);
  }
}

function onComp(project: ResolvedProject, id: string, then: (comp: ResolvedComposition) => Located): Located {
  const comp = project.compositions.find((c) => c.composition.id === id);
  return comp ? then(comp) : conflict("its composition is gone");
}
type TrackRef = ResolvedProject["tracks"][number]["mediaRef"]["id"];
function onTrack(project: ResolvedProject, id: string, then: (lane: Lane, ref: TrackRef) => Located): Located {
  const track = project.tracks.find((t) => t.scene.id === id);
  return track ? then(laneOf(track), track.mediaRef.id) : conflict("its track is gone");
}

// ─── in a composition ───────────────────────────────────────────────────────

interface Play { t0: CompT; t1: CompT; span: Span; clips: Clip[] }
type Found = { is: "once"; play: Play } | typeof DONE | ReturnType<typeof conflict>;

/** Every place a composition plays all of a stretch of `ref` in one go. It can run on over clips that were
 *  one: what is between them is no tape. */
export function playsOf(comp: ResolvedComposition, lanes: readonly Lane[], ref: string, { from, to }: Span): Play[] {
  const played = compSlots(comp.taus).flatMap((s) => (s.kind === "audio" && isAudioTau(s.tau) ? [{ seg: s.seg, clip: s.tau }] : []));
  const flush = (a: CompSeg, b: CompSeg): boolean =>
    b.refId === ref && Math.abs(b.outStart - outEnd(a)) < TOL &&
    (Math.abs(b.srcStart - a.srcEnd) < TOL || (b.srcStart > a.srcEnd && Object.keys(tapeBetween(lanes, a.srcEnd, b.srcStart)).length === 0));
  return played.flatMap(({ seg }, i): Play[] => {
    if (seg.refId !== ref || seg.srcStart > from + TOL || seg.srcEnd <= from + TOL) return [];
    let j = i;
    while (played[j].seg.srcEnd < to - TOL) {
      if (j + 1 >= played.length || !flush(played[j].seg, played[j + 1].seg)) return [];
      j++;
    }
    return [{ t0: outOf(seg, from), t1: outOf(played[j].seg, to), span: { from, to }, clips: played.slice(i, j + 1).map((p) => p.clip) }];
  });
}

/** Whether any of this tape is in a clip of the composition. */
const inComp = (comp: ResolvedComposition, lanes: readonly Lane[], ref: string, tape: Tape, struck: boolean): boolean =>
  comp.taus.some((t) => isAudioTau(t) && !!t.isBlocked === struck && t.audioSegment.mediaRefId === ref && tapesMeet(tapeBetween(lanes, t.audioSegment.offset, endOf(t)), tape));
const endOf = (c: Clip): RefT => plus(c.audioSegment.offset, c.audioSegment.duration);

function findRun(project: ResolvedProject, comp: ResolvedComposition, run: Run): Found {
  const lanes = lanesOf(project, run.ref);
  const spans = findTape(lanes, run.tape);
  const plays = spans.flatMap((s) => playsOf(comp, lanes, run.ref, s));
  if (plays.length === 1 && run.alone) return { is: "once", play: plays[0] };
  // tape played more than once, then or now: only the clip itself says which was meant
  const its = plays.filter((p) => p.clips[0].id === run.clip);
  if (its.length === 1) return { is: "once", play: its[0] };
  if (plays.length > 0) return conflict(AGAIN);
  if (inComp(comp, lanes, run.ref, run.tape, false)) return conflict(spans.length > 0 ? "part of it is already taken out" : "the recordings under it are no longer side by side as they were");
  if (inComp(comp, lanes, run.ref, run.tape, true)) return conflict("it is struck");
  return spans.length > 0 ? DONE : conflict("this recording is no longer on the tracks as it was");
}

function take(project: ResolvedProject, comp: ResolvedComposition, runs: readonly Run[]): Located {
  const found = runs.map((r) => findRun(project, comp, r));
  const refused = found.find((f) => f.is === "conflict");
  if (refused) return refused;
  const plays = found.flatMap((f) => (f.is === "once" ? [f.play] : []));
  if (plays.length === 0) return DONE;
  if (plays.length < runs.length) return conflict("part of it is already taken out");
  if (plays.some(leavesAHair)) return conflict(HAIR);
  const segs = compSlots(comp.taus).flatMap((s) => (s.kind === "audio" ? [s.seg] : []));
  for (const [i, p] of plays.entries()) {
    const next = plays[i + 1];
    if (next === undefined) break;
    if (next.t0 < p.t1 - TOL) return conflict("its clips are in another order now");
    if (segs.some((s) => Math.min(outEnd(s), next.t0) - Math.max(s.outStart, p.t1) > AT_EDGE)) return conflict("something else plays in the middle of it now");
  }
  return once(taking(project, comp, plays));
}

const leavesAHair = ({ span: { from, to }, clips }: Play): boolean => isHair(from - clips[0].audioSegment.offset) || isHair(endOf(clips[clips.length - 1]) - to);

function taking(project: ResolvedProject, comp: ResolvedComposition, plays: readonly Play[]): Edit[] {
  const [{ t0, span: { from, to }, clips }] = plays, [{ id, audioSegment: a }] = clips;
  const within = plays.length === 1 && clips.length === 1;
  // a clip taken whole is a range deleted, which the cut refuses
  if (within && a.duration - (to - from) >= MIN_TRIM_DUR) return buildFillerCutEdit(project, { op: "cut", comp: cname(comp), tauId: id, refId: a.mediaRefId, s0: from, s1: to });
  return buildCompRangeDeleteEdits(project, { comp: cname(comp), t0, t1: plays[plays.length - 1].t1 });
}

type Trim<W extends "in" | "out"> = Extract<Deed, { kind: "trim"; way: W }>;
const MOVED = "that edge of the clip has been moved since";

function trimIn(project: ResolvedProject, comp: ResolvedComposition, d: Trim<"in">): Located {
  const found = findRun(project, comp, d.run);
  if (found.is !== "once") return found;
  const { span: { from, to }, clips } = found.play, a = clips[0].audioSegment;
  const last = clips[clips.length - 1];
  if (d.edge === "start" ? Math.abs(a.offset - from) > TOL : Math.abs(endOf(last) - to) > TOL) return conflict(MOVED);
  if (leavesAHair(found.play)) return conflict(HAIR);
  if (clips.length > 1 || a.duration - (to - from) < MIN_TRIM_DUR) return once(taking(project, comp, [found.play]));
  return once(buildCompTrimEdit(project, { op: "trim", comp: cname(comp), tauId: clips[0].id, edge: d.edge, toSrcTime: d.edge === "start" ? to : from }));
}

function trimOut(project: ResolvedProject, comp: ResolvedComposition, d: Trim<"out">): Located {
  const lanes = lanesOf(project, d.gives.ref);
  const spans = findTape(lanes, d.gives.tape);
  if (spans.length !== 1) return conflict(spans.length > 1 ? "this tape is on the tracks more than once" : "the recordings under it are no longer side by side as they were");
  const [gives] = spans;
  const found = findRun(project, comp, d.beside);
  if (found.is !== "once") return conflict(MOVED);
  const clip = d.edge === "start" ? found.play.clips[0] : found.play.clips[found.play.clips.length - 1];
  const edge = d.edge === "start" ? clip.audioSegment.offset : endOf(clip);
  const [lo, hi] = d.edge === "start" ? [gives.to, edge] : [edge, gives.from];
  if (hi - lo < -TOL) return playsOf(comp, lanes, d.gives.ref, gives).some((p) => p.clips.includes(clip)) ? DONE : conflict(MOVED);
  if (hi - lo > TOL && Object.keys(tapeBetween(lanes, lo, hi)).length > 0) return conflict(MOVED);
  return once(buildCompTrimEdit(project, { op: "trim", comp: cname(comp), tauId: clip.id, edge: d.edge, toSrcTime: d.edge === "start" ? gives.from : gives.to }));
}

// ─── on a track ─────────────────────────────────────────────────────────────

const TWICE = "the track plays this more than once";
const overlapping = (parts: readonly { band: Band }[]): boolean =>
  parts.some((p, i) => parts.slice(i + 1).some((q) => Math.min(p.band[1], q.band[1]) - Math.max(p.band[0], q.band[0]) > TOL));

/** What is still heard of the bands goes silent. Two silences over the same words leave both silent,
 *  whichever came first. */
function silence(project: ResolvedProject, lane: Lane, ref: TrackRef, bands: readonly Band[]): Located {
  const parts = bands.flatMap((b) => partsIn(lane.heard, b));
  if (overlapping(parts)) return conflict(TWICE);
  if (parts.length === 0) return DONE;
  if (parts.some((p) => p.band[1] - p.band[0] < MIN_TRIM_DUR)) return conflict("less than a frame of it is still heard beside what is silent now, too little to silence by itself");
  if (parts.some(({ band: [a, b] }) => lane.heard.some((s) => partsIn([s], [a, b]).length > 0 && (isHair(a - s.srcStart) || isHair(s.srcEnd - b))))) return conflict(HAIR);
  const { edits, skipped } = buildTrackRedactBatchEdits(project, parts.map(({ band: [s0, s1] }) => ({ track: trackById(ref), s0, s1 })));
  return skipped.length > 0 ? conflict(skipped[0].reason) : once(edits);
}

const seconds = (bands: readonly Band[]): number => bands.reduce((s, [a, b]) => s + b - a, 0);

/** The bands are heard again: all of them silent now, or none. */
function restore(project: ResolvedProject, lane: Lane, ref: TrackRef, bands: readonly Band[]): Located {
  const parts = bands.flatMap((b) => partsIn(lane.recorded, b)), heard = bands.flatMap((b) => partsIn(lane.heard, b));
  if (overlapping(parts)) return conflict(TWICE);
  if (seconds(heard.map((p) => p.band)) > seconds(bands) - MIN_TRIM_DUR) return DONE;
  if (heard.length > 0) return conflict("part of it is heard again already");
  if (seconds(parts.map((p) => p.band)) < seconds(bands) - TOL) return conflict("the silence over it has been changed since, and no longer says where in it this was");
  if (parts.some((p, i) => i > 0 && Math.abs(p.at.from - parts[i - 1].at.to) > TOL)) return conflict("the silence over it is in several places now");
  const s0 = parts[0].at.from, s1 = parts[parts.length - 1].at.to;
  if (lane.heard.some((s) => isHair(s0 - outEnd(s)) || isHair(s.outStart - s1))) return conflict(HAIR);
  return once(giveBack(project, lane, ref, parts, bands));
}

/** The restore the editor's drag makes, which starts at an edge of the silence. In the middle of one, which
 *  another silence beside it has made longer, it is given back as the undo of a silence gives it. */
function giveBack(project: ResolvedProject, lane: Lane, ref: TrackRef, parts: readonly { at: Span }[], bands: readonly Band[]): Edit[] {
  const s0 = refAsSeq(parts[0].at.from), s1 = refAsSeq(parts[parts.length - 1].at.to);
  if (lane.heard.some((s) => Math.abs(outEnd(s) - s0) < TOL || Math.abs(s.outStart - s1) < TOL)) return buildTrackRestoreEdit(project, { op: "restore", track: trackById(ref), s0, s1 });
  const back: AppliedLane = { kind: "silence", refId: ref, track: asTrackName(ref), bands: bands.map(([a, b]) => [a, b]) };
  const plan = computeRevert(project, buildActionRow({ op: "silence-range", at: "", lanes: [back] }, null));
  if (!plan.ok) throw new Refused(plan.reason);
  return plan.edits;
}

// ─── taking back ────────────────────────────────────────────────────────────

/** The tape under a row's bands, on the document its write was planned on: by lane, then by band. */
export const tapesOf = (project: ResolvedProject, row: ActionEntry): Tape[][] =>
  (row.applied ?? []).map((l) => (l.track === undefined ? l.bands.map(([a, b]) => tapeBetween(lanesOf(project, l.refId), a, b)) : []));

/** A clip's text as its row has it, unless the words there are others now: one silenced on its track since is
 *  no longer the sequence's, and a clip that says it is one the app refuses. */
function saidNow(project: ResolvedProject, ref: string, { offset, duration }: { offset: RefT; duration: number }, said: string): string {
  const now = renderFormattedWords(sliceFormattedWords(project.sequenceWordsById.get(ref) ?? [], offset, duration));
  return wordKeys(now).join(" ") === wordKeys(said).join(" ") ? said : now || " ";
}

/** The row with its bands in compositions where their tape is now. (`computeRevert` moves them by one track's
 *  clock: where a spread came between the two, that gives back other audio than was taken.) */
function rowHere(project: ResolvedProject, { row, tapes }: Trace): ActionEntry | null {
  let lost = false;
  const applied = (row.applied ?? []).map((lane, i): AppliedLane => {
    if (lane.track !== undefined) return lane;
    const lanes = lanesOf(project, lane.refId);
    const bands = lane.bands.map((was, k): [RefT, RefT] => {
      const spans = findTape(lanes, tapes[i]?.[k] ?? {});
      if (spans.length !== 1) { lost = true; return was; }
      return [spans[0].from, spans[0].to];
    });
    const by = bands.map((b, k) => [b[0] - lane.bands[k][0], b[1] - lane.bands[k][1]]).flat();
    const still = by.every((d) => Math.abs(d) < SAME), even = by.every((d) => Math.abs(d - by[0]) < TOL);
    // the clip it was taken from is known by its span: that has moved too, or been stretched
    const host = !lane.host || !even ? undefined : still ? lane.host : { ...lane.host, offset: plus(lane.host.offset, by[0]) };
    const at = { ...lane, bands: still ? lane.bands : bands, src: undefined };
    if (at.kind === "unmute" || at.kind === "silence") return at;
    return { ...at, host, ...(at.said !== undefined && host ? { said: saidNow(project, at.refId, host, at.said) } : {}) };
  });
  return lost ? null : { ...row, applied };
}

function revert(project: ResolvedProject, d: Extract<Deed, { kind: "revert" }>, rows: Rows): Located {
  const trace = rows.get(d.undoes);
  if (!trace) return conflict("the edit it takes back was not made here, so there is nothing of it to take back");
  const log = [...rows.values()].map((t) => t.row), { row } = trace;
  if (row.id !== undefined && reversedIds(log).has(row.id)) return DONE;
  // on a track: the opposite must have a place here
  for (const l of row.applied ?? []) {
    if (l.track === undefined || (l.kind !== "silence" && l.kind !== "restore")) continue;
    const track = laneTrack(project, l);
    const opposite = track && (l.kind === "silence" ? restore : silence)(project, laneOf(track), track.mediaRef.id, l.bands);
    if (opposite?.is === "conflict") return opposite;
  }
  const here = rowHere(project, trace);
  if (!here) return conflict("the recordings under it are no longer side by side as they were");
  // what was given back is cut out again, from the first clip that plays it (`buildCompCutBatchEdits`)
  const twice = (here.applied ?? []).some((l) => {
    const comp = l.track === undefined && l.kind === "restore" && laneComp(project, l);
    return comp && l.bands.some(([from, to]) => playsOf(comp, lanesOf(project, l.refId), l.refId, { from, to }).length > 1);
  });
  if (twice) return conflict(AGAIN);
  const plan = computeEditorRevert(project, here, log.map((r) => (r === row ? here : r)));
  return plan.ok ? { is: "once", edits: plan.edits, rowEdits: plan.laneEdits, reverses: row } : conflict(plan.reason);
}
