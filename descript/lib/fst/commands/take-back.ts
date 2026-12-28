/**
 * commands/take-back.ts — how a command is taken back, and audio given back out of the middle of a silence:
 * the part of locate.ts that goes through the action log's own undo (lib/fst/revert.ts,
 * lib/fst/editor-revert.ts).
 *
 *   in      a project, what is to be taken back, and the History rows of the commands made on it
 *   out     as locate.ts
 *   owns    where a row's bands are on this document
 *   not     in the page: the log's code reads files
 */
import { plus, type RefT } from "../../clock-types.js";
import { SAME } from "../../coordinate-clock.js";
import { asTrackName } from "../../id-types.js";
import { Refused } from "../../refused.js";
import type { ResolvedProject } from "../../types.js";
import type { AppliedLane } from "../action-log.js";
import { computeEditorRevert } from "../editor-revert.js";
import { laneComp, laneTrack } from "../lane-home.js";
import { buildActionRow, reversedIds, type ActionEntry } from "../resolved.js";
import { computeRevert, saidNow } from "../revert.js";
import type { Deed } from "./command.js";
import { AGAIN, DONE, conflict, playsOf, restore, silence, type Located, type Rows, type Trace, type Undoing } from "./locate.js";
import { TOL, findTape, laneOf, lanesOf, tapeBetween, type Tape } from "./tape.js";

export const undoing: Undoing = {
  giveBack: (project, ref, bands) => {
    const back: AppliedLane = { kind: "silence", refId: ref, track: asTrackName(ref), bands: bands.map(([a, b]) => [a, b]) };
    const plan = computeRevert(project, buildActionRow({ op: "silence-range", at: "", lanes: [back] }, null));
    if (!plan.ok) throw new Refused(plan.reason);
    return plan.edits;
  },
  revert,
};

/** The tape under a row's bands, on the document its write was planned on: by lane, then by band. */
export const tapesOf = (project: ResolvedProject, row: ActionEntry): Tape[][] =>
  (row.applied ?? []).map((l) => (l.track === undefined ? l.bands.map(([a, b]) => tapeBetween(lanesOf(project, l.refId), a, b)) : []));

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
    const at = { ...lane, bands: still ? lane.bands : bands, src: undefined, ends: undefined };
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
    const opposite = track && (l.kind === "silence" ? restore(project, laneOf(track), track.mediaRef.id, l.bands, undoing) : silence(project, laneOf(track), track.mediaRef.id, l.bands));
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
