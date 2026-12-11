/**
 * layout — assign each ViewSegment a [x, width] on the derived "view-x" axis,
 * plus the mapping functions between composition time and view-x.
 *
 * view-x is a 4th, derived axis (see docs/folded-source-timeline.md): kept /
 * silence / visible-cut take duration-proportional width; collapsed-skip /
 * source-change / jump take a fixed marker width. Faithful port of fst.py's
 * `relayout`, `compToX`, `xToSeg`. Pure — no canvas, no DOM.
 */

import type { ViewSegment } from "./types.js";

export interface LaidOut {
  seg: ViewSegment;
  x: number;
  w: number;
}

export interface LayoutOptions {
  /** Pixels per second of kept/silence/visible-cut audio. */
  pxps: number;
  /** Fixed width (px) for non-duration markers (skip / source-change / jump). */
  markPx: number;
  /** Collapse mode: removed gaps vanish (playback view) — markers get 0 width. */
  collapse: boolean;
}

function segWidth(seg: ViewSegment, opts: LayoutOptions): number {
  switch (seg.type) {
    case "kept":
    case "silence":
      return (seg.outEnd - seg.outStart) * opts.pxps;
    case "visible-cut":
      return opts.collapse ? 0 : (seg.sourceEnd - seg.sourceStart) * opts.pxps;
    case "collapsed-skip":
    case "source-change":
    case "jump":
    default:
      return opts.collapse ? 0 : opts.markPx;
  }
}

export function layoutSegments(segs: ViewSegment[], opts: LayoutOptions): LaidOut[] {
  const out: LaidOut[] = [];
  let x = 0;
  for (const seg of segs) {
    const w = segWidth(seg, opts);
    out.push({ seg, x, w });
    x += w;
  }
  return out;
}

export function totalWidth(laid: LaidOut[]): number {
  if (laid.length === 0) return 0;
  const last = laid[laid.length - 1];
  return last.x + last.w;
}

/**
 * Composition time → view-x. Discontinuous: the playhead hops across cuts,
 * because only playable (kept/silence) segments carry composition time. Returns
 * 0 if t falls in no playable segment (matches fst.py).
 */
export function compTimeToViewX(laid: LaidOut[], t: number): number {
  for (const { seg, x, w } of laid) {
    if (!seg.playable) continue;
    if (t >= seg.outStart - 1e-6 && t <= seg.outEnd + 1e-6) {
      const span = Math.max(1e-6, seg.outEnd - seg.outStart);
      return x + ((t - seg.outStart) / span) * w;
    }
  }
  return 0;
}

/** View-x (in layout px, pre-scroll) → index into `laid`, or -1. */
export function viewXToIndex(laid: LaidOut[], px: number): number {
  for (let i = 0; i < laid.length; i++) {
    const { x, w } = laid[i];
    if (px >= x && px < x + w) return i;
  }
  return -1;
}

/** View-x → the source position it points at, when over a segment that has source time. */
export function viewXToSource(laid: LaidOut[], px: number): { sourceId: string; sourceTime: number } | null {
  const i = viewXToIndex(laid, px);
  if (i < 0) return null;
  const { seg, x, w } = laid[i];
  if (seg.type === "kept") {
    const frac = w > 0 ? (px - x) / w : 0;
    return { sourceId: seg.sourceId, sourceTime: seg.sourceStart + frac * (seg.sourceEnd - seg.sourceStart) };
  }
  if (seg.type === "visible-cut") {
    const frac = w > 0 ? (px - x) / w : 0;
    return { sourceId: seg.sourceId, sourceTime: seg.sourceStart + frac * (seg.sourceEnd - seg.sourceStart) };
  }
  return null;
}
