/**
 * layout.ts — where each view segment sits in the editor's fold lane, and the maps between
 * composition time and that lane's x.
 *
 * In: the derived view segments (derive-segments.ts) in order, the zoom (px per second) and
 * whether removed material is collapsed. Out: one {x, w} per segment, and from those the
 * mappings a gesture or a painter needs. x is CONTENT px: CSS px from the start of the
 * composition, before scrolling.
 *
 * Must not know: the canvas, the scroll position, device pixels, the store or the playhead. A
 * lookup that can miss says so (null / -1) and the caller picks its own fallback.
 *
 * Kept, silence and visible-cut segments are as wide as they are long. A struck clip is as wide as it
 * would be if it played, in either view, though no composition time falls in it. The other markers stand
 * for a stretch of any length, so they get a small width of their own. See
 * docs/folded-source-timeline.md.
 */

import { outOf, type CompSeg, SAME, holds } from "../coordinate-clock.js";
import { plus, zero } from "../clock-types.js";
import type { CompT, RefT } from "../clock-types.js";
import type { KeptSegment, RemovedSegment, ViewSegment } from "./types.js";

type OutSpan = "outStart" | "outEnd";
type SourceSpan = "sourceStart" | "sourceEnd";
/** The fields of each kind of view segment the layout reads. */
export type LayoutSeg =
  | Pick<KeptSegment, "type" | "playable" | OutSpan | SourceSpan | "speed">
  | Pick<Extract<ViewSegment, { type: "silence" }>, "type" | "playable" | OutSpan>
  | Pick<RemovedSegment, "type" | "playable" | SourceSpan>
  | Pick<Extract<ViewSegment, { type: "struck" }>, "type" | "playable" | "drawn">
  | Pick<Extract<ViewSegment, { type: "source-change" | "jump" }>, "type" | "playable">;

export interface Slot {
  x: number;
  w: number;
}

/** Segments with their slots, index for index. The client's view slice is one. */
export interface LaidOut<S extends LayoutSeg = LayoutSeg> {
  segs: readonly S[];
  layout: readonly Slot[];
}

export interface LayoutOptions {
  /** px per second */
  pxps: number;
  /** playback view: removed material takes no width */
  collapse: boolean;
}

/** A source-change or jump: instantaneous, so it stays compact at every zoom. */
export const MARK_MIN = 44;
/** A collapsed skip is drawn as if it lasted this long (seconds), so it scales with zoom, between bounds. */
const SKIP_SEC = 2.5;
const SKIP_MIN = 22;
const SKIP_MAX = 150;

export function segWidth(s: LayoutSeg, { pxps, collapse }: LayoutOptions): number {
  if (s.type === "kept" || s.type === "silence") return (s.outEnd - s.outStart) * pxps;
  if (s.type === "struck") return s.drawn * pxps; // room on screen, not time: it has none
  if (collapse) return 0;
  if (s.type === "visible-cut") return (s.sourceEnd - s.sourceStart) * pxps;
  if (s.type === "collapsed-skip") return Math.max(SKIP_MIN, Math.min(SKIP_MAX, SKIP_SEC * pxps));
  return MARK_MIN;
}

export function layoutSegments(segs: readonly LayoutSeg[], opts: LayoutOptions): { layout: Slot[]; totalPx: number } {
  const layout: Slot[] = [];
  let x = 0;
  for (const s of segs) {
    const w = segWidth(s, opts);
    layout.push({ x, w });
    x += w;
  }
  return { layout, totalPx: x };
}

/** The zoom at which the whole composition is `width` px wide. Marks keep their size at any zoom, so with
 *  many of them it may not fit; then the furthest out there is. */
export function fitPxps(segs: readonly LayoutSeg[], collapse: boolean, width: number): number {
  let lo = 0.02, hi = 6000;
  for (let i = 0; i < 40; i++) {
    const mid = Math.sqrt(lo * hi);
    if (layoutSegments(segs, { pxps: mid, collapse }).totalPx > width) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** Composition time to x. -1 when no playable segment holds `t` (0 is a real x). A time on a cut is drawn
 *  where the clip before it ends, left of any cut material: closed at both ends, as an edge is drawn. */
export function compToX({ segs, layout }: LaidOut, t: CompT): number {
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i], L = layout[i];
    if (s.playable && t >= s.outStart - SAME && t <= s.outEnd + SAME) {
      const sp = Math.max(1e-6, s.outEnd - s.outStart);
      return L.x + ((t - s.outStart) / sp) * L.w;
    }
  }
  return -1;
}

/** compToX that never misses while anything is playable: a time in no segment takes the nearest
 *  playable edge, so an armed range stays visible when one end sits in a gap. */
export function compToXClamped(v: LaidOut, t: CompT): number {
  const x = compToX(v, t);
  if (x >= 0) return x;
  let bestX = -1, bestD = 1e18;
  for (let i = 0; i < v.segs.length; i++) {
    const s = v.segs[i], L = v.layout[i];
    if (!s.playable) continue;
    const dS = Math.abs(s.outStart - t);
    if (dS < bestD) { bestD = dS; bestX = L.x; }
    const dE = Math.abs(s.outEnd - t);
    if (dE < bestD) { bestD = dE; bestX = L.x + L.w; }
  }
  return bestX;
}

/** Which segment is drawn at x; -1 past either end. A segment with no width is never hit. */
export function segAtX(layout: readonly Slot[], px: number): number {
  return layout.findIndex((L) => px >= L.x && px < L.x + L.w);
}

const compInSlot = (s: { outStart: CompT; outEnd: CompT }, L: Slot, px: number): CompT =>
  plus(s.outStart, ((px - L.x) / Math.max(1, L.w)) * Math.max(1e-6, s.outEnd - s.outStart));

/** x to composition time; null over removed material or past the ends. */
export function xToComp({ segs, layout }: LaidOut, px: number): CompT | null {
  const i = segAtX(layout, px);
  if (i < 0) return null;
  const s = segs[i];
  return s.playable ? compInSlot(s, layout[i], px) : null;
}

/** x to composition time for a drag: every x maps, and moving right never goes back in time.
 *  Over removed material it holds at the end of the last playable segment. */
export function xToCompHeld({ segs, layout }: LaidOut, px: number): CompT {
  let last: CompT | null = null;
  for (let i = 0; i < layout.length; i++) {
    const s = segs[i], L = layout[i];
    if (!s.playable) continue;
    if (px < L.x) return last ?? s.outStart;
    if (px <= L.x + L.w) return compInSlot(s, L, px);
    last = s.outEnd;
  }
  return last ?? zero();
}

/** The playable segment a finding at `t` is about. A finding at a cut sits exactly on the
 *  boundary and is about the audio after it, so `t` is nudged forward. -1 when none holds it. */
export function segAtBiasAfter(segs: readonly LayoutSeg[], t: CompT): number {
  const te = plus(t, 0.005);
  return segs.findIndex((s) => s.playable && holds(s.outStart, s.outEnd, te));
}

/** The segment to select when jumping to `t`: the one holding it, else the playable one that
 *  starts nearest. -1 only when nothing is playable. */
export function segForJump(segs: readonly LayoutSeg[], t: CompT): number {
  let idx = segAtBiasAfter(segs, t);
  if (idx >= 0) return idx;
  let best = 1e18;
  segs.forEach((s, i) => {
    const d = s.playable ? Math.abs(s.outStart - t) : Infinity;
    if (d < best) { best = d; idx = i; }
  });
  return idx;
}

/** x of a segment's start or end edge. */
export function edgeX(layout: readonly Slot[], i: number, edge: "start" | "end"): number {
  const L = layout[i];
  return edge === "start" ? L.x : L.x + L.w;
}

/** The source time drawn at x inside the segment `s` in slot `L`, held to the segment. */
export function srcAtX(s: { sourceStart: RefT; sourceEnd: RefT }, L: Slot, px: number): RefT {
  const f = Math.max(0, Math.min(1, (px - L.x) / Math.max(1, L.w)));
  return plus(s.sourceStart, f * (s.sourceEnd - s.sourceStart));
}

/** A clip as the piece of the timeline it plays, to ask it `srcOf` (what plays at a composition time)
 *  and `outOf` (when a source time plays). Neither is held to the clip. */
export const pieceIn = (s: Pick<KeptSegment, "sourceId" | "speed" | SourceSpan | OutSpan>): CompSeg =>
  ({ outStart: s.outStart, refId: s.sourceId, srcStart: s.sourceStart, srcEnd: s.sourceEnd, speed: s.speed });

/** The fields of a view segment srcToCompAt walks. */
export type SrcCompSeg = Pick<KeptSegment, "type" | "sourceId" | "speed" | SourceSpan | OutSpan> | { type: Exclude<ViewSegment["type"], "kept"> };

/** Where a source time on ref `ref` plays in the composition: exact when the point is kept; when
 *  it falls in removed material, the splice where the last kept material BEFORE it ends; null =
 *  nothing of this ref before t is in the comp. The ONE splice rule: a source-lane click and the
 *  undo re-arm (client/aud-rearm.ts) both use it. */
export function srcToCompAt(segs: readonly SrcCompSeg[], ref: string | null | undefined, t: RefT): CompT | null {
  const id = ref || "";
  let best: CompT | null = null, bestEnd = -1;
  for (const s of segs) {
    if (s.type !== "kept" || s.sourceId !== id) continue;
    if (holds(s.sourceStart, s.sourceEnd, t)) return outOf(pieceIn(s), t);
    if (s.sourceEnd <= t + SAME && s.sourceEnd > bestEnd) { bestEnd = s.sourceEnd; best = s.outEnd; }
  }
  return best;
}
