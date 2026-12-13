// Stat counters, title cards and lower thirds (docs/titles-stats.md): where a block goes beside the person. The face
// boxes over the block (./type.ts blockFaces, frame px) give the head's extent; a stat, a terminal or a stack of tags
// goes in the clear room on one side of it, and a lower third or a place stamp in a bottom corner that the head does
// not reach. Nothing here moves with the head: the place is chosen once per block, from every face over it.
import type { Rect } from "./types";
import type { TitleSide } from "../types/titles";

/** The head as the layout keeps clear of it: every face box over the block, grown for hair, ears and chin. */
export interface Head {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** the face's own centre and height (median), for vertical placement */
  cy: number;
  h: number;
  /** the face boxes themselves, ungrown: what a block that may cover hair, a shoulder or the body keeps clear of */
  face: { x0: number; x1: number; y0: number; y1: number };
}

export const ROOM = {
  /** a face box grown by these fractions of its width each side, of its height above (hair) and below (chin) */
  growX: 0.18,
  growTop: 0.45,
  growBottom: 0.2,
  /** the frame margin, of the width (title safe) and of the height */
  marginX: 0.06,
  marginY: 0.08,
  /** the gap between the head and a block beside it, of the width */
  gap: 0.035,
};

/** The head over the block, or undefined with no faces. */
export function headOf(faces: Rect[]): Head | undefined {
  if (!faces.length) return undefined;
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const w = med(faces.map((f) => f.w));
  const h = med(faces.map((f) => f.h));
  return {
    x0: Math.min(...faces.map((f) => f.x)) - ROOM.growX * w,
    x1: Math.max(...faces.map((f) => f.x + f.w)) + ROOM.growX * w,
    y0: Math.min(...faces.map((f) => f.y)) - ROOM.growTop * h,
    y1: Math.max(...faces.map((f) => f.y + f.h)) + ROOM.growBottom * h,
    cy: med(faces.map((f) => f.y + f.h / 2)),
    h,
    face: {
      x0: Math.min(...faces.map((f) => f.x)),
      x1: Math.max(...faces.map((f) => f.x + f.w)),
      y0: Math.min(...faces.map((f) => f.y)),
      y1: Math.max(...faces.map((f) => f.y + f.h)),
    },
  };
}

/** The clear band on one side of the head, [x0, x1] in frame px, and which side it is. */
export interface Room {
  side: TitleSide;
  x0: number;
  x1: number;
  /** the edge next to the head (x0 on the right side, x1 on the left) */
  inner: number;
}

/** The side with more room (or the one asked for), and the band there between the head and the frame margin. */
export function roomBeside(head: Head | undefined, W: number, want?: TitleSide): Room {
  const m = ROOM.marginX * W;
  const g = ROOM.gap * W;
  if (!head) {
    // no face (a screen, a slide): the right half
    const side = want ?? "right";
    return side === "right"
      ? { side, x0: 0.55 * W, x1: W - m, inner: 0.55 * W }
      : { side, x0: m, x1: 0.45 * W, inner: 0.45 * W };
  }
  const left = head.x0 - g - m;
  const right = W - m - (head.x1 + g);
  const side = want ?? (right >= left ? "right" : "left");
  return side === "right"
    ? { side, x0: head.x1 + g, x1: W - m, inner: head.x1 + g }
    : { side, x0: m, x1: head.x0 - g, inner: head.x0 - g };
}

/**
 * The band beside the face box itself (not the grown head) on one side, out to `edge` (of the width) from the
 * frame's edge: for a block that may cover hair, an ear or a shoulder but never the face. With no faces, the right
 * half.
 */
export function bandBeside(
  head: Head | undefined,
  W: number,
  want: TitleSide | undefined,
  faceGap: number,
  edge: number,
): Room {
  if (!head) return roomBeside(undefined, W, want);
  const l = head.face.x0 - faceGap * W - edge * W;
  const r = W - edge * W - (head.face.x1 + faceGap * W);
  const side = want ?? (r >= l ? "right" : "left");
  return side === "right"
    ? { side, x0: head.face.x1 + faceGap * W, x1: W - edge * W, inner: head.face.x1 + faceGap * W }
    : { side, x0: edge * W, x1: head.face.x0 - faceGap * W, inner: head.face.x0 - faceGap * W };
}

/**
 * A portrait frame (9:16) has no room beside a head: what stands beside it on a landscape frame (a stat, chips, a
 * time jump, a terminal) goes centred under the chin instead, its top `chinGap` face heights below the face box.
 */
export const UNDER = { chinGap: 0.25 };

/** Whether a W × H frame is portrait, where the blocks beside the head go under the chin (`underChin`). */
export const isPortrait = (W: number, H: number): boolean => H > W;

/** The band under the chin on a portrait frame: across the frame between the margins, from under the face box down
 *  to the bottom margin (with no faces, from the middle of the frame). */
export function underChin(
  head: Head | undefined,
  W: number,
  H: number,
): { x0: number; x1: number; top: number; bottom: number } {
  return {
    x0: ROOM.marginX * W,
    x1: W - ROOM.marginX * W,
    top: head ? head.face.y1 + UNDER.chinGap * head.h : 0.5 * H,
    bottom: H - ROOM.marginY * H,
  };
}

/** Whether two rects overlap. */
export const overlaps = (a: Rect, b: { x0: number; x1: number; y0: number; y1: number }): boolean =>
  a.x < b.x1 && a.x + a.w > b.x0 && a.y < b.y1 && a.y + a.h > b.y0;

/**
 * A bottom-corner box of size w × h (a lower third, a stamp): bottom left or right at the frame margin, on the side
 * asked for, else the side with more room beside the head (left on a tie). If the head reaches it there, the other
 * corner, whichever the head covers less of.
 */
export function bottomCorner(
  head: Head | undefined,
  W: number,
  H: number,
  w: number,
  h: number,
  bottomFrac: number,
  want?: TitleSide,
): { x: number; y: number; side: TitleSide } {
  const m = ROOM.marginX * W;
  const y = bottomFrac * H - h;
  const at = (side: TitleSide) => ({ x: side === "left" ? m : W - m - w, y, side });
  const preferred: TitleSide = want ?? (head && W - head.x1 > head.x0 + 1 ? "right" : "left");
  if (!head || want) return at(preferred);
  const cover = (side: TitleSide) => {
    const r = at(side);
    const ox = Math.max(0, Math.min(r.x + w, head.x1) - Math.max(r.x, head.x0));
    const oy = Math.max(0, Math.min(r.y + h, head.y1) - Math.max(r.y, head.y0));
    return ox * oy;
  };
  const other: TitleSide = preferred === "left" ? "right" : "left";
  return cover(preferred) <= cover(other) ? at(preferred) : at(other);
}
