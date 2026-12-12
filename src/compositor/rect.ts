// Axis-aligned layout arithmetic: what the browser's box model, object-fit and CSS transforms come to once every
// transform in the renderer is a scale or a translate. A `Placed` is a piece of a source picture and where it
// lands; the functions below are the CSS operations on it.

import type { Rect } from "./types";

export interface Placed {
  /** source px */
  crop: Rect;
  /** layout px */
  dst: Rect;
}

export const rect = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

/** A "x% y%" / "center 40%" position (object-position, transform-origin) as fractions; a missing y is `dy`. */
export function parsePosition(s: string | undefined, dx = 0.5, dy = 0.5): { x: number; y: number } {
  if (!s) return { x: dx, y: dy };
  const word = (w: string, d: number): number => {
    if (w === "center") return 0.5;
    if (w === "left" || w === "top") return 0;
    if (w === "right" || w === "bottom") return 1;
    const n = parseFloat(w);
    return Number.isFinite(n) ? n / 100 : d;
  };
  const parts = s.trim().split(/\s+/);
  return { x: word(parts[0], dx), y: parts.length > 1 ? word(parts[1], dy) : dy };
}

/** object-fit: cover (or contain) of a sw×sh picture in `box`, positioned by object-position fractions: the whole
 *  picture and the rect it is drawn at, before the box clips it. */
export function fit(
  sw: number,
  sh: number,
  box: Rect,
  mode: "cover" | "contain" | "fill",
  pos: { x: number; y: number } = { x: 0.5, y: 0.5 },
): Placed {
  const crop = rect(0, 0, sw, sh);
  if (mode === "fill") return { crop, dst: { ...box } };
  const k = mode === "cover" ? Math.max(box.w / sw, box.h / sh) : Math.min(box.w / sw, box.h / sh);
  const w = sw * k;
  const h = sh * k;
  return { crop, dst: rect(box.x + (box.w - w) * pos.x, box.y + (box.h - h) * pos.y, w, h) };
}

/** The part of `p` inside `clip` (overflow: hidden, or the element's own box under object-fit). Null: none of it. */
export function clipTo(p: Placed, clip: Rect): Placed | null {
  const x0 = Math.max(p.dst.x, clip.x);
  const y0 = Math.max(p.dst.y, clip.y);
  const x1 = Math.min(p.dst.x + p.dst.w, clip.x + clip.w);
  const y1 = Math.min(p.dst.y + p.dst.h, clip.y + clip.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const kx = p.crop.w / p.dst.w;
  const ky = p.crop.h / p.dst.h;
  return {
    crop: rect(p.crop.x + (x0 - p.dst.x) * kx, p.crop.y + (y0 - p.dst.y) * ky, (x1 - x0) * kx, (y1 - y0) * ky),
    dst: rect(x0, y0, x1 - x0, y1 - y0),
  };
}

/** transform: scale(s) about the point (ox, oy) of `box` (fractions of it): applied to a rect in the same space. */
export function scaleAbout(r: Rect, s: number, box: Rect, origin: { x: number; y: number }): Rect {
  const cx = box.x + box.w * origin.x;
  const cy = box.y + box.h * origin.y;
  return rect(cx + (r.x - cx) * s, cy + (r.y - cy) * s, r.w * s, r.h * s);
}

export const translate = (r: Rect, dx: number, dy: number): Rect => rect(r.x + dx, r.y + dy, r.w, r.h);

/** CSS border-radius on a w×h box as elliptical radii in px: a percentage is of the width along x and of the
 *  height along y; a number is px. Radii that overlap are scaled down together, as CSS does. */
export function cornerRadii(r: string | number | undefined, w: number, h: number): { rx: number; ry: number } {
  if (!r) return { rx: 0, ry: 0 };
  let rx: number;
  let ry: number;
  if (typeof r === "string") {
    const n = parseFloat(r);
    if (!Number.isFinite(n)) return { rx: 0, ry: 0 };
    if (r.trim().endsWith("%")) {
      rx = (n / 100) * w;
      ry = (n / 100) * h;
    } else rx = ry = n;
  } else rx = ry = r;
  const f = Math.min(1, rx > 0 ? w / (2 * rx) : 1, ry > 0 ? h / (2 * ry) : 1);
  return { rx: rx * f, ry: ry * f };
}
