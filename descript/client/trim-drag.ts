// client/trim-drag.ts — the arithmetic of dragging a clip's edge on the fold lane.
//
// In: the laid-out view (segments, slots, zoom, collapse), the words to snap to, the recorded
// spans per lane, and the pointer's content x. Out: which edge is grabbed, the source time the
// edge would move to, and the view to draw while it moves.
//
// Must not know: the canvas, mouse events, the store, or how a trim is saved. fold.ts turns the
// pointer into content px and dispatches the edit.

import { outOf } from "../lib/coordinate-clock.js";
import { earlier, later, plus, playedLen } from "../lib/clock-types.js";
import type { CompT, RefT, SeqT } from "../lib/clock-types.js";
import { edgeX, layoutSegments, srcAtX, type LaidOut, type LayoutOptions, type Slot, pieceIn } from "../lib/fst/layout.js";
import { isSped, SPED_WHY } from "../lib/fst/sped-clips.js";
import { keptAt, type KeptSegment, type RemovedSegment, type ViewSegment } from "../lib/fst/types.js";

/** What the drag reads of the view (the store's view slice is one). */
export interface TrimView extends LaidOut<ViewSegment>, LayoutOptions {
  words: readonly { t: RefT; e: RefT; ref: string }[];
  /** ref -> lanes -> recorded [start, end] spans */
  refClips: Readonly<Record<string, readonly (readonly [SeqT, SeqT][])[]>>;
}

export type Edge = "start" | "end";
export interface EdgeAt { segIdx: number; edge: Edge }
/** An edge being dragged, by the clip it is on: `segIdx` is only where that clip was last seen. */
export interface HeldEdge extends EdgeAt { tauId: string }
export interface EdgeCand extends EdgeAt { /** px from the pointer */ d: number }

/** Grab radius of an edge handle (px). */
export const HANDLE_PX = 10;
/** Word snap: this many px, and never more than this many seconds, so it is subtle at every zoom. */
const SNAP_SEC = 0.12;
const SNAP_PX = 6;
/** The smallest clip a trim leaves (seconds). */
export const TRIM_MIN = 0.03;

const editable = (s: ViewSegment): boolean => s.type === "kept" && !isSped(s);

/** Every clip edge within reach of `cx`, nearest first. At a cut two edges share an x, so both
 *  come back and pickEdge chooses. */
export function edgeCands({ segs, layout }: LaidOut<ViewSegment>, cx: number): EdgeCand[] {
  const out: EdgeCand[] = [];
  segs.forEach((s, segIdx) => {
    if (!editable(s)) return;
    for (const edge of ["start", "end"] as const) {
      const d = Math.abs(cx - edgeX(layout, segIdx, edge));
      if (d <= HANDLE_PX) out.push({ segIdx, edge, d });
    }
  });
  return out.sort((a, b) => a.d - b.d);
}

/** The nearest edge and the one it meets, when they are too near each other for x to say which is meant. */
export function sharedCut(layout: readonly Slot[], cands: readonly EdgeCand[]): [EdgeCand, EdgeCand] | null {
  const a = cands[0], b = a && cands.find((c) => c.edge !== a.edge);
  return b && Math.abs(edgeX(layout, a.segIdx, a.edge) - edgeX(layout, b.segIdx, b.edge)) <= HANDLE_PX ? [a, b] : null;
}

/** The edge a press grabs. Where the left clip's end and the right clip's start meet, x cannot
 *  say which is meant, so the pointer's height on the lane does: top = the end, bottom = the start
 *  (and in the middle of a tall lane the space between, space-drag.ts). Either edge can then be dragged both ways. */
export function pickEdge(layout: readonly Slot[], cands: readonly EdgeCand[], topHalf: boolean): EdgeCand | null {
  const cut = sharedCut(layout, cands);
  if (!cut) return cands[0] ?? null;
  return cut.find((c) => (c.edge === "end") === topHalf) ?? null;
}

/** Which half of the lane an edge's handle is drawn in: the half pickEdge gives it at a shared
 *  cut, null (full height) for an edge on its own. Edges that share an x are at most two
 *  segments apart (a removed segment of no width lies between them). */
export function handleHalf({ segs, layout }: LaidOut<ViewSegment>, i: number, edge: Edge): "top" | "bottom" | null {
  const x = edgeX(layout, i, edge), other = edge === "end" ? "start" : "end";
  for (let j = Math.max(0, i - 2); j <= Math.min(segs.length - 1, i + 2); j++) {
    if (j === i || !editable(segs[j])) continue;
    if (Math.abs(edgeX(layout, j, other) - x) <= HANDLE_PX) return edge === "end" ? "top" : "bottom";
  }
  return null;
}

/** The held edge on the segments as they are now. A refresh in the middle of a drag (another edit
 *  landing) rebuilds the list, and the clip can be at another index or gone: null when gone. */
export function seated<D extends HeldEdge>(segs: readonly ViewSegment[], held: D): D | null {
  const isIt = (s: ViewSegment | undefined): boolean => s?.type === "kept" && s.tauId === held.tauId;
  if (isIt(segs[held.segIdx])) return held;
  const segIdx = segs.findIndex(isIt);
  return segIdx < 0 ? null : { ...held, segIdx };
}

/** `src` moved to the nearest word edge inside [lo, hi], if one is in reach. */
export function snapToWord(words: TrimView["words"], pxps: number, lo: RefT, hi: RefT, src: RefT): RefT {
  let best = src, bd = Math.min(SNAP_SEC, SNAP_PX / Math.max(1, pxps));
  for (const w of words) {
    if (w.e < lo || w.t > hi) continue;
    for (const t of [w.t, w.e]) {
      const d = Math.abs(t - src);
      if (d < bd) { bd = d; best = t; }
    }
  }
  return best;
}

/** The removed band beside a clip edge when an outward drag can open into it: drawn (not
 *  collapsed), on the clip's own source, and carrying a source span. */
function outwardGap({ segs, collapse }: Pick<TrimView, "segs" | "collapse">, i: number, edge: Edge): { at: number; gap: RemovedSegment } | null {
  if (collapse) return null;
  const at = edge === "end" ? i + 1 : i - 1, gap = segs[at];
  return gap && (gap.type === "visible-cut" || gap.type === "collapsed-skip") && gap.sourceId === keptAt(segs, i).sourceId ? { at, gap } : null;
}

/** The nearest clip on the same source in SOURCE order: an extension past it would replay
 *  material the composition plays somewhere else. */
function sourceOrderBound(segs: readonly ViewSegment[], i: number, edge: Edge): RefT | null {
  const s = keptAt(segs, i);
  let best: RefT | null = null;
  segs.forEach((n, j) => {
    if (j === i || n.type !== "kept" || n.sourceId !== s.sourceId) return;
    if (edge === "start") { if (n.sourceEnd <= s.sourceStart + 1e-6 && (best == null || n.sourceEnd > best)) best = n.sourceEnd; }
    else if (n.sourceStart >= s.sourceEnd - 1e-6 && (best == null || n.sourceStart < best)) best = n.sourceStart;
  });
  return best;
}

/** Where the recording around `at` begins or ends, the widest across the lanes. */
function recordingBound(refClips: TrimView["refClips"], refId: string, at: RefT, edge: Edge): SeqT | null {
  let best: SeqT | null = null;
  for (const lane of refClips[refId] || []) for (const cl of lane) {
    if (at < cl[0] - 1e-6 || at > cl[1] + 1e-6) continue;
    const b = edge === "start" ? cl[0] : cl[1];
    if (best == null || (edge === "start" ? b < best : b > best)) best = b;
  }
  return best;
}

/**
 * How far an edge may move OUTWARD, as a source time.
 *
 * The next clip along the composition bounds it when it plays the same source further on; how
 * the removed band between them is drawn makes no difference. Across a backward jump the
 * neighbour bounds nothing (the trim builder skips its overlap guard there too, buildCompTrimEdit
 * in lib/fst/edits.ts), so the bound is then the nearest clip in source order, then the extent of
 * the recording, then the edge itself.
 */
export function outwardRoom(v: Pick<TrimView, "segs" | "collapse" | "refClips">, i: number, edge: Edge): RefT {
  const s = keptAt(v.segs, i), step = edge === "end" ? 1 : -1;
  const at = edge === "end" ? s.sourceEnd : s.sourceStart;
  for (let j = i + step; j >= 0 && j < v.segs.length; j += step) {
    const n = v.segs[j];
    if (n.type === "visible-cut" || n.type === "collapsed-skip" || n.type === "jump") continue;
    if (n.type === "kept" && n.sourceId === s.sourceId) {
      if (edge === "end" && n.sourceStart >= at) return n.sourceStart;
      if (edge === "start" && n.sourceEnd <= at) return n.sourceEnd;
    }
    break;
  }
  const beside = outwardGap(v, i, edge);
  if (beside) return edge === "end" ? beside.gap.sourceEnd : beside.gap.sourceStart;
  return sourceOrderBound(v.segs, i, edge) ?? recordingBound(v.refClips, s.sourceId, at, edge) ?? at;
}

/**
 * The source time the dragged edge goes to with the pointer at `cx`.
 *
 * Inside the clip that is the time drawn there. Past the clip's edge the drag keeps the lane's
 * own scale, one second per `pxps` px, whatever width the removed band is drawn at: a skip
 * marker shows 30 s in 100 px, and mapping through it made 5 px move the edge 1.5 s. Held to
 * outwardRoom on one side and TRIM_MIN on the other. `free` turns word snapping off.
 */
export function dragSource(v: TrimView, at: EdgeAt, cx: number, free: boolean): RefT {
  const s = keptAt(v.segs, at.segIdx), L = v.layout[at.segIdx], past = cx - edgeX(v.layout, at.segIdx, at.edge);
  const room = outwardRoom(v, at.segIdx, at.edge);
  // only words of the recording this clip plays: another's are on another clock
  const snap = (lo: RefT, hi: RefT, t: RefT): RefT => (free ? t : snapToWord(v.words.filter((w) => w.ref === s.sourceId), v.pxps, lo, hi, t));
  if (at.edge === "end") {
    const src = past > 0 ? plus(s.sourceEnd, past / v.pxps) : srcAtX(s, L, cx);
    return later(plus(s.sourceStart, TRIM_MIN), earlier(room, snap(s.sourceStart, room, src)));
  }
  const src = past < 0 ? plus(s.sourceStart, past / v.pxps) : srcAtX(s, L, cx);
  return earlier(plus(s.sourceEnd, -TRIM_MIN), later(room, snap(room, s.sourceEnd, src)));
}

/** Dragged all the way across: the release removes the clip instead of leaving a TRIM_MIN stub. */
export function atTrimFloor(s: Pick<KeptSegment, "sourceStart" | "sourceEnd">, edge: Edge, src: number): boolean {
  return edge === "end" ? src <= s.sourceStart + TRIM_MIN + 1e-6 : src >= s.sourceEnd - TRIM_MIN - 1e-6;
}

/** The stretch between the playhead and one edge of the clip it is in: what trimming that edge to
 *  the playhead takes out. A string is why there is none. */
export function headSpan(segs: readonly ViewSegment[], head: CompT, edge: Edge): [CompT, CompT] | string {
  const s = segs.find((c) => c.type === "kept" && head >= c.outStart && head < c.outEnd);
  if (s?.type !== "kept") return "the playhead is not on a clip";
  if (isSped(s)) return SPED_WHY;
  const span: [CompT, CompT] = edge === "start" ? [s.outStart, head] : [head, s.outEnd];
  return span[1] - span[0] < TRIM_MIN ? `the playhead is already at the clip's ${edge}` : span;
}

/** What the fold lane draws. */
export interface FoldView { segs: ViewSegment[]; layout: Slot[]; scrollX: number }

/**
 * The view to DRAW while an edge is dragged to source time `to`: the clip follows it, the
 * removed band beside it gives up or takes the same span, and everything downstream shifts.
 * Null when the segment is not a clip.
 *
 * Only for drawing. Pointer x must keep mapping through the settled view, or the drag would
 * feed back into itself.
 */
export function dragPreview(v: TrimView & { scrollX: number }, at: EdgeAt, to: RefT): FoldView | null {
  const s = v.segs[at.segIdx];
  if (s?.type !== "kept") return null;
  const segs = v.segs.slice();
  segs[at.segIdx] = at.edge === "end"
    ? { ...s, sourceEnd: to, outEnd: outOf(pieceIn(s), to) }
    : { ...s, sourceStart: to, outStart: plus(s.outEnd, -playedLen(s.sourceEnd - to, s.speed)) };
  const beside = outwardGap(v, at.segIdx, at.edge);
  if (beside) {
    const g = { ...beside.gap };
    if (at.edge === "end") g.sourceStart = earlier(to, g.sourceEnd);
    else g.sourceEnd = later(to, g.sourceStart);
    if (g.type === "collapsed-skip") g.duration = Math.max(0, g.sourceEnd - g.sourceStart);
    segs[beside.at] = g;
  }
  const { layout } = layoutSegments(segs, v);
  // A start edge keeps the clip's RIGHT edge still, so the edge under the pointer is the one that moves.
  const scrollX = at.edge === "end" ? v.scrollX : v.scrollX + edgeX(layout, at.segIdx, "end") - edgeX(v.layout, at.segIdx, "end");
  return { segs, layout, scrollX };
}
