/**
 * commands/locate.ts — where a command's tape is on this document, and the edits that do it there.
 *
 *   in      a project, a deed, and the History rows of the commands already made on it (for a revert)
 *   out     found once, with its edits; or already so; or a conflict, with the reason
 *   owns    what counts as found: ALL of the tape, on every track, in one place, with nothing else in it. A
 *           place that is only near, or one of two alike, is a conflict: a guess would change other audio
 *   not     how an edit is made: each goes through the builder of today's write (lib/fst/edits.ts), which can
 *           refuse it too. Nor how one is taken back: that reads the log's own code, which reads files, and
 *           this is in the page as well. It is given (`Undoing`; take-back.ts is the one there is)
 */
import { plus, refAsSeq, type CompT, type RefT } from "../../clock-types.js";
import { AT_EDGE, compSlots, outEnd, outOf, type CompSeg } from "../../coordinate-clock.js";
import { trackById } from "../../id-types.js";
import { cname } from "../../pick-comp.js";
import type { Edit } from "../../store/types.js";
import { isAudioTau, type AudioTau, type ResolvedComposition, type ResolvedProject } from "../../types.js";
import { MIN_TRIM_DUR, buildCompRangeDeleteEdits, buildCompTrimEdit, buildFillerCutEdit, buildTrackRedactBatchEdits, buildTrackRestoreEdit } from "../edits.js";
import type { ActionEntry } from "../resolved.js";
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
/** The part of it that needs the action log's own code (take-back.ts). */
export interface Undoing {
  /** `bands` of a track heard again out of the middle of a silence, as the undo of a silence gives them */
  giveBack(project: ResolvedProject, ref: TrackRef, bands: readonly Band[]): Edit[];
  revert(project: ResolvedProject, does: Extract<Deed, { kind: "revert" }>, rows: Rows): Located;
}
export const AGAIN = "the composition plays this more than once, and which was meant can no longer be told";
export const conflict = (why: string) => ({ is: "conflict", why }) as const;
export const DONE = { is: "done" } as const;
/** An edit moves its edge rather than leave a piece shorter than a frame. Where a clip ends that near only on
 *  this document, the builder would take up to a frame more, or less, than was asked, and not say so. */
const HAIR = "a clip now begins or ends less than a frame from an edge of it, and it would take a hair more than was asked";
const isHair = (left: number): boolean => left > TOL && left < MIN_TRIM_DUR - TOL;
const once = (edits: Edit[]): Located => ({ is: "once", edits, rowEdits: edits });

export function locate(project: ResolvedProject, does: Command["does"], rows: Rows, undoing: Undoing): Located {
  try {
    return find(project, does, rows, undoing);
  } catch (e) {
    return conflict((e as Error).message); // the builder refuses it here
  }
}

function find(project: ResolvedProject, does: Deed, rows: Rows, undoing: Undoing): Located {
  switch (does.kind) {
    case "cut":
    case "delete-range": return onComp(project, does.comp, (comp) => take(project, comp, does.runs));
    case "trim": return onComp(project, does.comp, (comp) => (does.way === "in" ? trimIn(project, comp, does) : trimOut(project, comp, does)));
    case "silence": return onTrack(project, does.track, (lane, ref) => silence(project, lane, ref, does.bands));
    case "restore": return onTrack(project, does.track, (lane, ref) => restore(project, lane, ref, does.bands, undoing));
    case "revert": return undoing.revert(project, does, rows);
  }
}

function onComp(project: ResolvedProject, id: string, then: (comp: ResolvedComposition) => Located): Located {
  const comp = project.compositions.find((c) => c.composition.id === id);
  return comp ? then(comp) : conflict("its composition is gone");
}
export type TrackRef = ResolvedProject["tracks"][number]["mediaRef"]["id"];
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
  // a clip taken whole is a range deleted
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
export function silence(project: ResolvedProject, lane: Lane, ref: TrackRef, bands: readonly Band[]): Located {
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
export function restore(project: ResolvedProject, lane: Lane, ref: TrackRef, bands: readonly Band[], undoing: Undoing): Located {
  const parts = bands.flatMap((b) => partsIn(lane.recorded, b)), heard = bands.flatMap((b) => partsIn(lane.heard, b));
  if (overlapping(parts)) return conflict(TWICE);
  if (seconds(heard.map((p) => p.band)) > seconds(bands) - MIN_TRIM_DUR) return DONE;
  if (heard.length > 0) return conflict("part of it is heard again already");
  if (seconds(parts.map((p) => p.band)) < seconds(bands) - TOL) return conflict("the silence over it has been changed since, and no longer says where in it this was");
  if (parts.some((p, i) => i > 0 && Math.abs(p.at.from - parts[i - 1].at.to) > TOL)) return conflict("the silence over it is in several places now");
  const s0 = parts[0].at.from, s1 = parts[parts.length - 1].at.to;
  if (lane.heard.some((s) => isHair(s0 - outEnd(s)) || isHair(s.outStart - s1))) return conflict(HAIR);
  // the restore the editor's drag makes starts at an edge of the silence; in the middle of one, which another
  // silence beside it has made longer, it is given back as the undo of a silence gives it
  const from = refAsSeq(s0), to = refAsSeq(s1);
  if (lane.heard.some((s) => Math.abs(outEnd(s) - from) < TOL || Math.abs(s.outStart - to) < TOL)) return once(buildTrackRestoreEdit(project, { op: "restore", track: trackById(ref), s0: from, s1: to }));
  return once(undoing.giveBack(project, ref, bands));
}
