// Animated charts (docs/charts.md): the pure geometry the chart's ops are built from. Number formats, nice axis
// ticks, a monotone curve through a line's points, colour mixing, and where the card goes: beside the head (the side
// with more room, from every face box over the chart) or the whole frame. Nothing here knows about time.
import type { ChartFormat, ChartPlace } from "../types/chart";
import type { Rect } from "./types";

// --- numbers ---

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A number as the table writes its numbers: prefix, decimals, thousands commas, suffix; or a clock. */
export function formatChartValue(v: number, f: ChartFormat, decimals = f.decimals): string {
  if (f.clock) {
    const s = Math.round(v);
    const neg = s < 0 ? "-" : "";
    const a = Math.abs(s);
    if (f.clock === "h:mm:ss")
      return `${neg}${Math.floor(a / 3600)}:${pad2(Math.floor((a % 3600) / 60))}:${pad2(a % 60)}`;
    if (f.clock === "h:mm") {
      const m = Math.round(a / 60);
      return `${neg}${Math.floor(m / 60)}:${pad2(m % 60)}`;
    }
    return `${neg}${Math.floor(a / 60)}:${pad2(a % 60)}`;
  }
  const neg = v < 0 ? "-" : "";
  let num = Math.abs(v).toFixed(decimals);
  if (f.commas) {
    const [i, d] = num.split(".");
    num = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d !== undefined ? `.${d}` : "");
  }
  return `${neg}${f.prefix}${num}${f.suffix}`;
}

/** The decimals an axis tick needs at this step (no more than the data's own). */
export function tickDecimals(step: number, f: ChartFormat): number {
  if (f.clock) return 0;
  let d = 0;
  while (d < 6 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-6) d++;
  return Math.min(Math.max(d, 0), Math.max(f.decimals, d));
}

const CLOCK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600];

/** Round axis ticks over [lo, hi]: at most `max` of them, on 1/2/2.5/5 × 10ⁿ (or whole clock units). */
export function niceTicks(lo: number, hi: number, max = 5, clock = false): { lo: number; hi: number; ticks: number[] } {
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
  const rough = (hi - lo) / Math.max(1, max - 1);
  let step: number;
  if (clock) step = CLOCK_STEPS.find((s) => s >= rough) ?? Math.ceil(rough / 3600) * 3600;
  else {
    const mag = 10 ** Math.floor(Math.log10(rough));
    const n = rough / mag;
    step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
  }
  const a = Math.floor(lo / step + 1e-9) * step;
  const b = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let t = a; t <= b + step * 1e-6; t += step) ticks.push(Math.round(t / step) * step);
  return { lo: a, hi: b, ticks };
}

// --- curves ---

/**
 * A monotone cubic (Fritsch–Carlson) through the points, sampled `per` times a span: it never overshoots a point,
 * so a line chart's curve does not invent a peak or a dip the data does not have.
 */
export function monotoneCurve(pts: [number, number][], per = 16): [number, number][] {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const dx = pts.slice(1).map((p, i) => p[0] - pts[i][0]);
  const s = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / (dx[i] || 1));
  const m = pts.map((_, i) =>
    i === 0 ? s[0] : i === n - 1 ? s[n - 2] : s[i - 1] * s[i] <= 0 ? 0 : (s[i - 1] + s[i]) / 2,
  );
  for (let i = 0; i < n - 1; i++) {
    if (s[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / s[i];
    const b = m[i + 1] / s[i];
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      m[i] = t * a * s[i];
      m[i + 1] = t * b * s[i];
    }
  }
  const out: [number, number][] = [pts[0]];
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    const h = x1 - x0;
    for (let k = 1; k <= per; k++) {
      const t = k / per;
      const h00 = 2 * t ** 3 - 3 * t ** 2 + 1;
      const h10 = t ** 3 - 2 * t ** 2 + t;
      const h01 = -2 * t ** 3 + 3 * t ** 2;
      const h11 = t ** 3 - t ** 2;
      out.push([x0 + t * h, h00 * y0 + h10 * h * m[i] + h01 * y1 + h11 * h * m[i + 1]]);
    }
  }
  return out;
}

/** The polyline up to x = `sx` (a sweep left to right), ending exactly at sx; empty before its first point. */
export function sweepTo(line: [number, number][], sx: number): [number, number][] {
  if (!line.length || sx < line[0][0]) return [];
  const out: [number, number][] = [];
  for (let i = 0; i < line.length; i++) {
    const p = line[i];
    if (p[0] <= sx) {
      out.push(p);
      continue;
    }
    const q = line[i - 1];
    const t = (sx - q[0]) / (p[0] - q[0] || 1);
    out.push([sx, q[1] + (p[1] - q[1]) * t]);
    break;
  }
  return out;
}

// --- colour ---

export type RGBA = [number, number, number, number];

/** #rgb, #rrggbb, #rrggbbaa, rgb(), rgba(): 0..255 channels and 0..1 alpha. Anything else is white. */
export function parseColor(c: string): RGBA {
  const s = c.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(s)?.[1];
  if (hex) {
    const h = hex.length <= 4 ? hex.replace(/./g, (x) => x + x) : hex;
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length >= 8 ? n(6) / 255 : 1];
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return [p[0] ?? 255, p[1] ?? 255, p[2] ?? 255, p[3] ?? 1];
  }
  return [255, 255, 255, 1];
}
export const rgba = ([r, g, b, a]: RGBA): string =>
  `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${Math.round(a * 1000) / 1000})`;
/** a → b by t (0..1), channel by channel, alpha too. */
export function mix(a: string, b: string, t: number): string {
  const x = parseColor(a);
  const y = parseColor(b);
  return rgba(x.map((v, i) => v + (y[i] - v) * t) as RGBA);
}
/** The colour at this alpha (times its own). */
export const withAlpha = (c: string, a: number): string => {
  const x = parseColor(c);
  return rgba([x[0], x[1], x[2], x[3] * a]);
};
/** Relative luminance, 0..1 (for dark or light type on a colour). */
export function luminance(c: string): number {
  const [r, g, b] = parseColor(c).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// --- where the card goes ---

/** The head as the card keeps clear of it: every face box over the chart, grown for hair, ears and chin. */
export interface Head {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  cy: number;
}

export const ROOM = {
  growX: 0.2,
  growTop: 0.5,
  growBottom: 0.25,
  /** frame margins, of the width and the height */
  marginX: 0.045,
  marginY: 0.08,
  /** the gap between the head and the card */
  gap: 0.025,
  /** the card's width, of the frame's, when beside the head: at least, at most */
  minW: 0.34,
  maxW: 0.44,
};

/** a portrait frame: the card across the frame, its top at `top` of the height (or under the chin), at most `maxH`
 *  of the height tall, and no shorter than `minH` when it moves under the chin */
export const PORTRAIT = { top: 0.52, maxH: 0.42, minH: 0.22 };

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
  };
}

/**
 * The card's box. `full`: the whole frame. Beside the head: on the side asked for, else the side with more room,
 * as wide as that room allows (between ROOM.minW and maxW of the frame, so a narrow room lets it overlap the
 * shoulder rather than shrink past reading), `h` tall, centred a little below the eyes, inside the margins. A
 * portrait frame has no room beside a head: the card goes across the lower part of the frame.
 */
export function placeCard(
  place: ChartPlace,
  head: Head | undefined,
  W: number,
  H: number,
  wantH: (w: number) => number,
): { box: Rect; full: boolean; side?: "left" | "right" } {
  if (place === "full") return { box: { x: 0, y: 0, w: W, h: H }, full: true };
  const mx = ROOM.marginX * W;
  const my = ROOM.marginY * H;
  if (H > W) {
    const w = W - 2 * mx;
    const h = Math.min(wantH(w), PORTRAIT.maxH * H);
    // under the chin when the head reaches below the card's usual top (a close webcam framing), shorter to fit
    // above the bottom margin; when that leaves too little, back to the usual place over the chest
    const under = head ? head.y1 + ROOM.gap * H : 0;
    if (under > PORTRAIT.top * H) {
      const room = H - my - under;
      if (room >= PORTRAIT.minH * H) return { box: { x: mx, y: under, w, h: Math.min(h, room) }, full: false };
    }
    return { box: { x: mx, y: Math.min(H - my - h, PORTRAIT.top * H), w, h }, full: false };
  }
  const gap = ROOM.gap * W;
  const left = head ? head.x0 - gap - mx : 0.45 * W;
  const right = head ? W - mx - (head.x1 + gap) : 0.45 * W;
  const side: "left" | "right" = place === "left" || place === "right" ? place : right > left ? "right" : "left";
  const room = side === "left" ? left : right;
  const w = Math.max(ROOM.minW * W, Math.min(ROOM.maxW * W, room));
  const h = Math.min(wantH(w), H - 2 * my);
  const x = side === "left" ? mx + Math.max(0, room - w) / 2 : W - mx - w - Math.max(0, room - w) / 2;
  const cy = head ? head.cy + 0.06 * H : H / 2;
  const y = Math.max(my, Math.min(H - my - h, cy - h / 2));
  return { box: { x, y, w, h }, full: false, side };
}
