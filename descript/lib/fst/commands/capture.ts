/**
 * commands/capture.ts — from today's write, on the document it was made on, to a command.
 *
 *   in      the project the person saw, the write, who made it, their commands before it
 *   out     the command, or why this write has none
 *   owns    nothing of what a write does: its own builder says, and the action log's reader
 *           (`computeAppliedLanes`) says which tape that was
 *   not     finding the place again; but a command that cannot be found on its own document is refused here
 */
import { resolveTrack } from "../../address.js";
import { plus, type RefT } from "../../clock-types.js";
import { compPlaces, holds } from "../../coordinate-clock.js";
import type { Edit } from "../../store/types.js";
import { isAudioTau, type ResolvedComposition, type ResolvedProject } from "../../types.js";
import { requireComposition } from "../../pick-comp.js";
import { computeAppliedLanes, type AppliedLane } from "../action-log.js";
import { MIN_TRIM_DUR, buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactRangeEdits, type FstEdit, type TrimSpec } from "../edits.js";
import type { WriteRequest } from "../write-request.js";
import { COMMAND_OF, buildsOn, commandId, type Command, type Deed, type Made, type Run } from "./command.js";
import { locate, playsOf, type Clip, type Undoing } from "./locate.js";
import { endsOnTape, findTape, lanesOf, tapeBetween, type Span } from "./tape.js";

export type Captured = { is: "command"; command: Command } | { is: "none"; why: string };
const none = (why: string): Captured => ({ is: "none", why });
class NotATape extends Error {}
/** Only asked whether the command has its place, not for the edits: and no write here takes one back. */
const NO_EDITS: Undoing = { giveBack: () => [], revert: () => { throw new NotATape("a revert is made from the command it takes back (`takeBack`)"); } };

export function capture(project: ResolvedProject, write: WriteRequest, made: Made, before: readonly Command[]): Captured {
  const name = write.kind === "edit" ? write.edit.op : write.kind;
  const has = COMMAND_OF[name];
  if (typeof has === "object") return none(has.why);
  if (write.kind !== "edit" && write.kind !== "delete-range" && write.kind !== "silence-range") return none("a revert is made from the command it takes back (`takeBack`)");
  let does: Deed;
  try {
    does = deedOf(project, write);
  } catch (e) {
    return none((e as Error).message); // the builder refuses the write, or there is no tape to know it by
  }
  const at = locate(project, does, new Map(), NO_EDITS);
  if (at.is !== "once") return none(at.is === "done" ? "it changes nothing" : at.why);
  return { is: "command", command: commandOf(does, made, before) };
}

/** The command that takes `command` back. */
export const takeBack = (command: Command, made: Made, before: readonly Command[]): Command =>
  commandOf({ kind: "revert", undoes: command.id, of: command.does }, made, before);

const commandOf = (does: Deed, made: Made, before: readonly Command[]): Command =>
  ({ ...made, id: commandId(made), needs: before.filter((b) => (does.kind === "revert" && does.undoes === b.id) || buildsOn(does, b.does)).map((b) => b.id), does });

type Plain = Extract<WriteRequest, { kind: "edit" | "delete-range" | "silence-range" }>;

function deedOf(project: ResolvedProject, write: Plain): Deed {
  if (write.kind === "delete-range") {
    const comp = requireComposition(project.compositions, write.range.comp);
    const { t0, t1 } = write.range;
    // an end in a silence of the composition's own is in no recording
    for (const [t, side] of [[plus(t0, MIN_TRIM_DUR), "starts"], [plus(t1, -MIN_TRIM_DUR), "ends"]] as const) {
      const on = compPlaces(comp.taus).find((p) => holds(p.start, p.end, t));
      if (on && !isAudioTau(on.tau)) throw new NotATape(`it ${side} in a silence of the composition, which is no recording's`);
    }
    // by its tape alone it would leave a space it goes over where it is
    if (compPlaces(comp.taus).some((p) => !isAudioTau(p.tau) && p.end - p.start > 1e-6 && p.start < write.range.t1 && p.end > write.range.t0)) throw new NotATape("there is a space of the composition in it, which is no recording's");
    return { kind: "delete-range", comp: comp.composition.id, runs: runsTaken(project, comp, buildCompRangeDeleteEdits(project, write.range)) };
  }
  if (write.kind === "silence-range") return onTrack(project, "silence", write.range.track, buildTrackRedactRangeEdits(project, write.range).edits);
  const e = write.edit;
  switch (e.op) {
    case "cut": {
      const comp = requireComposition(project.compositions, e.comp);
      return { kind: "cut", comp: comp.composition.id, runs: runsTaken(project, comp, buildFstEdits(project, e)) };
    }
    case "trim": return trimOf(project, e);
    case "redact": return onTrack(project, "silence", e.track, buildFstEdits(project, e));
    case "restore": return onTrack(project, "restore", e.track, buildFstEdits(project, e));
    case "merge":
    case "remove-taus":
    case "space":
    case "split":
    case "music":
    case "absorb": throw new NotATape(COMMAND_OF[e.op].why);
  }
}

const compLanes = (project: ResolvedProject, edits: Edit[]): AppliedLane[] => computeAppliedLanes(project, edits).filter((l) => l.track === undefined);

function onTrack(project: ResolvedProject, kind: "silence" | "restore", target: Extract<FstEdit, { op: "redact" }>["track"], edits: Edit[]): Deed {
  const track = resolveTrack(project, target);
  if ("reason" in track) throw new NotATape(track.reason);
  const bands = computeAppliedLanes(project, edits).flatMap((l) => (l.track !== undefined && l.kind === kind ? l.bands : []));
  if (bands.length === 0) throw new NotATape("no recording is under it");
  return { kind, track: track.scene.id, bands: bands.sort((a, b) => a[0] - b[0]) };
}

/** The run a composition's clip plays between two instants of what it cites. */
function runOf(project: ResolvedProject, comp: ResolvedComposition, clip: Clip, span: Span): Run {
  const { mediaRefId: ref, offset, duration } = clip.audioSegment;
  const lanes = lanesOf(project, ref);
  if (!endsOnTape(lanes, span)) throw new NotATape("an end of it is in silence that was put in on every track, which is no recording's");
  const tape = tapeBetween(lanes, span.from, span.to);
  const plays = findTape(lanes, tape).flatMap((s) => playsOf(comp, lanes, ref, s));
  return { ref, tape, clip: clip.id, alone: plays.length === 1, whole: span.to - span.from > duration - MIN_TRIM_DUR && span.from < plus(offset, MIN_TRIM_DUR) };
}

const clipIn = (comp: ResolvedComposition, id: string | undefined): Clip => {
  const tau = comp.taus.find((t) => t.id === id);
  if (!tau || !isAudioTau(tau) || tau.isBlocked) throw new NotATape("the clip is not played");
  return tau;
};

/** What the edits take out of the composition, in the order it plays. */
function runsTaken(project: ResolvedProject, comp: ResolvedComposition, edits: Edit[]): Run[] {
  // a struck clip the stretch goes over goes with it, and is not heard
  const struck = new Set(comp.taus.flatMap((t) => (t.isBlocked ? [t.id] : [])));
  const taken = compLanes(project, edits).flatMap((l) => (l.kind === "cut" && l.track === undefined && !struck.has(l.clip?.id ?? "") ? l.bands.map((b): { clip: Clip; span: Span } => ({ clip: clipIn(comp, l.clip?.id), span: { from: b[0], to: b[1] } })) : []));
  if (taken.length === 0) throw new NotATape("no recording is in it");
  const order = new Map(comp.taus.map((t, i) => [t.id, i]));
  return taken
    .sort((a, b) => (order.get(a.clip.id) ?? 0) - (order.get(b.clip.id) ?? 0) || a.span.from - b.span.from)
    .map(({ clip, span }) => runOf(project, comp, clip, span));
}

function trimOf(project: ResolvedProject, e: TrimSpec): Deed {
  const comp = requireComposition(project.compositions, e.comp);
  const [lane] = compLanes(project, buildFstEdits(project, e));
  const clip = clipIn(comp, e.tauId);
  if (lane === undefined || (lane.kind !== "cut" && lane.kind !== "restore")) throw new NotATape("the edge does not move");
  const [[from, to]] = lane.bands;
  const at = { kind: "trim", comp: comp.composition.id, edge: e.edge } as const;
  if (lane.kind === "cut") return { ...at, way: "in", run: runOf(project, comp, clip, { from, to }) };
  const { mediaRefId: ref, offset, duration } = clip.audioSegment;
  const lanes = lanesOf(project, ref), end: RefT = plus(offset, duration);
  if (!endsOnTape(lanes, { from, to })) throw new NotATape("an end of it is in silence that was put in on every track, which is no recording's");
  // the frame of the clip at that edge says which clip, and that the edge is still there
  const beside: Span = e.edge === "start" ? { from: offset, to: plus(offset, MIN_TRIM_DUR) } : { from: plus(end, -MIN_TRIM_DUR), to: end };
  return { ...at, way: "out", gives: { ref, tape: tapeBetween(lanes, from, to) }, beside: runOf(project, comp, clip, beside) };
}
