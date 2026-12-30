// client/music-strip.ts — the thin strip under the fold lane that says where there is music: what is in it, and what a
// click on it means.
//
// In: the fold's layout and scroll, the beds, the width. Out: a box for each bed in view, on the lane's own x, and the
// nearest bed out of view on each side; the place in a bed an x is. Must not know: the canvas, or Music mode.
import { earlier, later, type CompT } from "../lib/clock-types.js";
import { compToXClamped, xToCompHeld, type LaidOut } from "../lib/fst/layout.js";
import type { MusicBed } from "../lib/fst/music-view.js";

export type StripView = LaidOut & { scrollX: number };
type Bed = Pick<MusicBed, "id" | "start" | "end">;
export interface StripBox { bed: Bed; x: number; w: number }
export interface StripFrame { width: number; boxes: StripBox[]; before: Bed | null; after: Bed | null }

/** px — a bed is no narrower, so that it can be seen and hit with the whole episode in view */
export const BOX_LEAST = 6;
/** px — the sign for a bed out of view, at its end of the strip */
export const ASIDE_W = 92;
const NEAR = 4;

export function stripFrame(v: StripView, beds: readonly Bed[], width: number): StripFrame {
  const all = beds.map((bed): StripBox => {
    const x0 = compToXClamped(v, bed.start) - v.scrollX, x1 = compToXClamped(v, bed.end) - v.scrollX;
    // one that starts with the last word is all past the end: it has its place before that, not after
    return x1 - x0 >= BOX_LEAST ? { bed, x: x0, w: x1 - x0 } : { bed, x: x1 - BOX_LEAST < x0 && x0 + BOX_LEAST > width ? x1 - BOX_LEAST : x0, w: BOX_LEAST };
  });
  const boxes = all.filter((b) => b.x < width && b.x + b.w > 0);
  return { width, boxes, before: all.filter((b) => b.x + b.w <= 0).at(-1)?.bed ?? null, after: all.find((b) => b.x >= width)?.bed ?? null };
}

/** The bed at an x, and the place in it. A sign for one out of view means its start. */
export function stripAt(v: StripView, f: StripFrame, x: number): { bed: Bed; t: CompT } | null {
  const on = f.boxes.find((b) => x >= b.x && x <= b.x + b.w) ?? f.boxes.find((b) => x >= b.x - NEAR && x <= b.x + b.w + NEAR);
  if (on) return { bed: on.bed, t: later(on.bed.start, earlier(on.bed.end, xToCompHeld(v, x + v.scrollX))) };
  const aside = x < ASIDE_W ? f.before : x > f.width - ASIDE_W ? f.after : null;
  return aside && { bed: aside, t: aside.start };
}
