// Marks (docs/callouts.md): arrows, circles, underlines, boxes and highlighter drawn on over time, with a slight
// hand-drawn wobble, on a screenshot card (in its space: they move, push and turn with it) or on the frame.
//
// A mark's shape is made once per entry in its space's own pixels at rest (the card's box, or the frame): a few
// polylines, each with a width per point and the part of the draw-on it takes. At a frame each polyline is trimmed
// to how far it has been drawn (by arc length), mapped to where the card is now, and handed to the renderer as a
// stroke op. The wobble is smooth noise from a seed that is the mark's own, so a mark is the same on every frame
// and every render.
//
//   circle     an ellipse round the target, a little more than once round, starting upper left and ending a bit
//              outside where it began (as a hand closes a loop)
//   underline  a slightly rising line under the target, a little longer than it
//   box        the target's rectangle, drawn as one line whose corners overshoot
//   highlight  a wide flat band across the target, wiped left to right: multiply on a light page; on a dark one a
//              translucent wash (multiply would vanish there)
//   arrow      a curved shaft to the target (to its edge, from `from=` or from the roomier side), then the head's
//              two strokes
import { cardPoint, cardState, type CardContext, type CardEntry } from "./callout-card";
import type { MarkKind } from "../types/timeline";
import type { Op, StrokeOp, StrokePath } from "./types";

/** A mark entry's props: the action's fields, and what src/callouts/resolve.ts stamps at compile. */
export interface MarkProps {
  kind: MarkKind;
  on: string;
  rect?: [number, number, number, number];
  text?: string;
  to?: [number, number];
  from?: [number, number];
  color?: string;
  width?: number;
  draw?: number;
  /** the target, fractions of the space (the card's shown part, or the frame): the rect, or where OCR found the text */
  target?: [number, number, number, number];
  /** the card it is on, copied from the screenshot's entry (so an edit to the card is an edit to the mark) */
  card?: CardEntry;
  /** what is under the target is light (a white page): a highlighter multiplies there */
  light?: boolean;
  /** the text's own height when the target is the shape it sits on (a pill): fractions of the space */
  textH?: number;
  /** the other words round it (OCR, fractions of the space): an arrow keeps its shaft off them, a circle its ring */
  avoid?: [number, number, number, number][];
}

export const MARK = {
  /** default pen colour: a warm red that holds on a white page and on a dark terminal */
  color: "#FF3B30",
  /** highlighter: yellow; multiply at this opacity on a light page, a wash at `darkOpacity` on a dark one */
  highlight: { color: "#FFE330", opacity: 0.9, darkColor: "#FFD60A", darkOpacity: 0.32, height: 1.25 },
  /** pen widths at a 1920-wide frame */
  width: { arrow: 9, circle: 8, underline: 8, box: 7 },
  /** seconds to draw on */
  draw: { arrow: 0.5, circle: 0.5, underline: 0.32, box: 0.55, highlight: 0.38 },
  /** fade out over this at the mark's own end (one that ends before its card) */
  exitS: 0.2,
  shadow: { color: "rgba(0,0,0,0.35)", sigma: 2.5, dy: 1.5 },
} as const;

/** A box's fit round its target (px at 1080p): see boxShape. */
export const BOX = { pad: 0.3, minPad: 6, maxPad: 16, maxOver: 10, jitter: 4 } as const;

type Pt = [number, number];
interface Stroke {
  pts: Pt[];
  widths: number[];
  /** the part of the draw-on it takes, 0..1 */
  span: [number, number];
}
interface Shape {
  strokes: Stroke[];
  cap: "round" | "butt";
}

// --- noise ---

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth noise along s (0..1): three low sines with random phases, about −1..1. */
function wobble(r: () => number, cycles = 1.6): (s: number) => number {
  const parts = [1, 2.3, 4.1].map((k, i) => ({ f: k * cycles, ph: r() * Math.PI * 2, a: [0.6, 0.3, 0.12][i] }));
  return (s) => parts.reduce((acc, p) => acc + p.a * Math.sin(2 * Math.PI * p.f * s + p.ph), 0);
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A pen's width along a stroke: thin at the start, full, then thinning off at the end. */
function taper(s: number, w: number, inFrac = 0.08, outFrac = 0.18): number {
  const a = Math.min(1, 0.45 + (0.55 * s) / inFrac);
  const b = Math.min(1, 0.3 + (0.7 * (1 - s)) / outFrac);
  return w * Math.min(a, b);
}

// --- shapes, in the space's pixels at rest ---

interface Target {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The ellipse round a target: its two radii, chosen to touch the words round it (`avoid`) as little as it can.
 * The ring must hold the word's core (its box, less a little of the ascenders and descenders, as a hand-drawn ring
 * does); among the ellipses that do, the one whose ring (pen width included) crosses the fewest neighbouring
 * letters wins, and then the one closest to a natural fit: a pad of about half the text height all round.
 */
export function fitEllipse(
  t: Target,
  w: number,
  avoid: Target[],
  o: { textH?: number; space?: Target } = {},
): { rx: number; ry: number } {
  const cx = t.x + t.w / 2;
  const cy = t.y + t.h / 2;
  // the text's height: given when the target is a shape round the text (a pill), else most of the box OCR gives
  // (Vision's line boxes run from the ascenders to the descenders and a little past)
  const h = o.textH ?? 0.75 * t.h;
  const space = o.space;
  const near = avoid.filter(
    (a) =>
      !(a.x >= t.x - 1 && a.x + a.w <= t.x + t.w + 1 && a.y >= t.y - 1 && a.y + a.h <= t.y + t.h + 1) &&
      // the word the target is part of (a match inside a longer word) is not a neighbour
      !(cx > a.x && cx < a.x + a.w && cy > a.y && cy < a.y + a.h) &&
      a.x < cx + t.w + 3 * h &&
      a.x + a.w > cx - t.w - 3 * h &&
      a.y < cy + t.h / 2 + 3 * h &&
      a.y + a.h > cy - t.h / 2 - 3 * h,
  );
  // at least 0.35 text heights clear of the target's box at its sides, top and bottom, and round its corners
  const clear = 0.35 * h;
  const core = { x: t.w / 2 + 0.12 * h, y: t.h / 2 + 0.12 * h };
  const half = w / 2 + 1;
  let best: { rx: number; ry: number; cost: number } | undefined;
  for (let i = 0; i <= 20; i++) {
    const rx = t.w / 2 + Math.max(clear, 4) + h * 0.06 * i;
    // the smallest ry that holds the core's corners at this rx
    const q = 1 - (core.x * core.x) / (rx * rx);
    if (q <= 0.05) continue;
    const ryMin = core.y / Math.sqrt(q);
    for (let j = 0; j <= 14; j++) {
      const ry = Math.max(ryMin, t.h / 2 + clear) * (1 + 0.05 * j);
      let hits = 0;
      let off = 0;
      for (let k = 0; k < 72; k++) {
        const a = (k / 72) * 2 * Math.PI;
        const x = cx + rx * Math.cos(a);
        const y = cy + ry * Math.sin(a);
        if (near.some((b) => x > b.x - half && x < b.x + b.w + half && y > b.y - half && y < b.y + b.h + half)) hits++;
        // off the card: the ring would be cut by its edge
        if (
          space &&
          (x < space.x + half || x > space.x + space.w - half || y < space.y + half || y > space.y + space.h - half)
        )
          off++;
      }
      const natural = Math.abs(rx - t.w / 2 - 0.45 * h) / h + Math.abs(ry - t.h / 2 - 0.4 * h) / h;
      const cost = hits + 5 * off + 1.5 * natural;
      if (!best || cost < best.cost) best = { rx, ry, cost };
    }
  }
  return best ?? { rx: t.w / 2 + 0.6 * h, ry: t.h / 2 + 0.45 * h };
}

function circleShape(
  t: Target,
  w: number,
  avoid: Target[],
  fit: { textH?: number; space?: Target },
  r: () => number,
): Shape {
  const cx = t.x + t.w / 2;
  const cy = t.y + t.h / 2;
  const { rx, ry } = fitEllipse(t, w, avoid, fit);
  const start = (-150 + (r() - 0.5) * 30) * (Math.PI / 180);
  const sweep = (2 * Math.PI * (380 + r() * 25)) / 360;
  const n = 120;
  const wob = wobble(r, 1.2);
  const amp = Math.min(0.04, 4 / Math.min(rx, ry));
  const pts: Pt[] = [];
  const widths: number[] = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n;
    const a = start + s * sweep;
    // the loop closes a little outside where it began, and leans
    const k = 1 + amp * wob(s) + 0.035 * s;
    pts.push([cx + rx * k * Math.cos(a) + 0.03 * rx * Math.sin(a) * s, cy + ry * k * Math.sin(a)]);
    widths.push(taper(s, w, 0.05, 0.12));
  }
  return { strokes: [{ pts, widths, span: [0, 1] }], cap: "round" };
}

function underlineShape(t: Target, w: number, space: Target, r: () => number, textH?: number): Shape {
  // tight under the text: OCR's box runs from the ascenders to the descenders, the baseline about a fifth of its
  // height up from the bottom; the line's centre sits 0.15 text heights below the baseline
  const h = textH ?? 0.75 * t.h;
  const baseline = t.y + 0.8 * t.h;
  const x0 = t.x - 0.03 * t.w - 2;
  const x1 = t.x + t.w * 1.04 + 2;
  // never down at the card's edge
  const floor = space.y + space.h - w - 0.012 * Math.max(space.w, space.h);
  // but never up through the letters: below the baseline wins over the card's edge
  const y0 = Math.max(Math.min(baseline + 0.15 * h + w / 2, floor), baseline + w / 2);
  const rise = Math.min(0.012 * t.w, 6) * (0.6 + r() * 0.8);
  const wob = wobble(r, 1.1);
  const n = 48;
  const pts: Pt[] = [];
  const widths: number[] = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n;
    pts.push([x0 + (x1 - x0) * s, y0 - rise * s + 1.6 * wob(s) + 2.5 * Math.sin(Math.PI * s)]);
    widths.push(taper(s, w));
  }
  return { strokes: [{ pts, widths, span: [0, 1] }], cap: "round" };
}

/**
 * A box fits its target: a pad of BOX.pad text heights all round (the target's own height when it is the text, its
 * `textH` when it is the shape the text sits on), between BOX.minPad and BOX.maxPad px, so a tall rect gets the
 * same few px of air as a word and not a fraction of its own height. It stays on the space (the card), its pen
 * inside the edge.
 */
function boxShape(t: Target, w: number, space: Target, r: () => number, textH?: number): Shape {
  const pad = Math.min(BOX.maxPad, Math.max(BOX.minPad, BOX.pad * (textH ?? t.h)));
  const inset = w / 2 + BOX.jitter;
  const x0 = Math.max(space.x + inset, t.x - pad);
  const y0 = Math.max(space.y + inset, t.y - pad);
  const x1 = Math.min(space.x + space.w - inset, t.x + t.w + pad);
  const y1 = Math.min(space.y + space.h - inset, t.y + t.h + pad);
  const j = () => (r() - 0.5) * 2 * Math.min(BOX.jitter, 0.04 * Math.min(t.w, t.h) + 1.5);
  // the run past each corner, kept off the card's edge
  const room = Math.min(x0 - space.x, y0 - space.y, space.x + space.w - x1, space.y + space.h - y1) - w / 2;
  const over = Math.max(0, Math.min(BOX.maxOver, 0.04 * Math.max(t.w, t.h) + 3, room));
  // corners, clockwise from top left, each side running a little past its corner
  const corners: Pt[] = [
    [x0 + j(), y0 + j()],
    [x1 + j(), y0 + j()],
    [x1 + j(), y1 + j()],
    [x0 + j(), y1 + j()],
  ];
  const pts: Pt[] = [];
  const wob = wobble(r, 2);
  const per = 24;
  for (let side = 0; side < 4; side++) {
    const a = corners[side];
    const b = corners[(side + 1) % 4];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    for (let i = 0; i <= per; i++) {
      const s = i / per;
      const ext = side === 3 ? 0 : over * (s === 1 ? 1 : 0);
      const nrm = 1.4 * wob((side + s) / 4);
      pts.push([a[0] + dx * s + ux * ext - uy * nrm, a[1] + dy * s + uy * ext + ux * nrm]);
    }
  }
  pts.push([corners[0][0] + 0.06 * (x1 - x0), corners[0][1] + 1.5]);
  const widths = pts.map((_, i) => taper(i / (pts.length - 1), w, 0.03, 0.06));
  return { strokes: [{ pts, widths, span: [0, 1] }], cap: "round" };
}

function highlightShape(t: Target, r: () => number): Shape {
  const h = t.h * MARK.highlight.height;
  const x0 = t.x - 0.015 * t.w - 3;
  const x1 = t.x + t.w * 1.015 + 3;
  const cy = t.y + t.h / 2 + 0.04 * t.h;
  const wob = wobble(r, 0.8);
  const n = 24;
  const pts: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n;
    pts.push([x0 + (x1 - x0) * s, cy + 0.05 * h * wob(s) - 0.02 * h * s]);
  }
  return { strokes: [{ pts, widths: pts.map(() => h), span: [0, 1] }], cap: "butt" };
}

/** The point on rect `t`'s edge (grown by `gap`) along the line from its centre toward `from`. */
function edgeToward(t: Target, from: Pt, gap: number): Pt {
  const cx = t.x + t.w / 2;
  const cy = t.y + t.h / 2;
  const dx = from[0] - cx;
  const dy = from[1] - cy;
  const hw = t.w / 2 + gap;
  const hh = t.h / 2 + gap;
  const k = 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh, 1e-6);
  return [cx + dx * k, cy + dy * k];
}

/**
 * Where an arrow to `t` starts when from= does not say: out from the target's edge in the direction that keeps the
 * shaft off other text (`avoid`, the OCR lines round it) and inside the space, a little preferring a level
 * approach. Each candidate direction is scored; the best one wins.
 */
function arrowTail(t: Target, space: Target, avoid: Target[], len: number, gap: number, w: number): Pt {
  // the whole arrow stays on the card, a margin in from its edge: one hanging off reads as a mistake. Every
  // direction is tried (so it flips to the side with room); when none fits, it is shortened and tried again
  let best = tailToward(t, space, avoid, len, gap, w);
  for (let i = 0; i < 3 && best.out > 0; i++) {
    len *= 0.75;
    const shorter = tailToward(t, space, avoid, len, gap, w);
    if (shorter.out < best.out || shorter.out === 0) best = shorter;
  }
  return best.tail;
}

function tailToward(
  t: Target,
  space: Target,
  avoid: Target[],
  len: number,
  gap: number,
  w: number,
): { tail: Pt; out: number } {
  const cx = t.x + t.w / 2;
  const cy = t.y + t.h / 2;
  const size = Math.max(space.w, space.h);
  const slack = -(0.03 * size + w);
  const others = avoid.filter((a) => !(a.x < t.x + t.w && t.x < a.x + a.w && a.y < t.y + t.h && t.y < a.y + a.h));
  let best: { tail: Pt; score: number; out: number } | undefined;
  for (const deg of [-30, 30, -50, 50, 0, 150, -150, 130, -130, 180, -90, 90, -70, 70, -110, 110]) {
    const a = (deg * Math.PI) / 180;
    const dir: Pt = [Math.cos(a), Math.sin(a)];
    const start = edgeToward(t, [cx + dir[0] * 1e4, cy + dir[1] * 1e4], gap);
    const tail: Pt = [start[0] + dir[0] * len, start[1] + dir[1] * len];
    // the tail, and the shaft's bow (its middle pushed out a sixth of its length, either way)
    const outOf = (q: Pt) =>
      Math.max(0, space.x - slack - q[0]) +
      Math.max(0, q[0] - (space.x + space.w + slack)) +
      Math.max(0, space.y - slack - q[1]) +
      Math.max(0, q[1] - (space.y + space.h + slack));
    const mid: Pt = [(start[0] + tail[0]) / 2, (start[1] + tail[1]) / 2];
    const bow = 0.08 * len;
    const out =
      outOf(tail) +
      Math.min(
        outOf([mid[0] - dir[1] * bow, mid[1] + dir[0] * bow]),
        outOf([mid[0] + dir[1] * bow, mid[1] - dir[0] * bow]),
      );
    let crossings = 0;
    for (let i = 1; i <= 12; i++) {
      const x = start[0] + ((tail[0] - start[0]) * i) / 12;
      const y = start[1] + ((tail[1] - start[1]) * i) / 12;
      if (others.some((o) => x > o.x - 4 && x < o.x + o.w + 4 && y > o.y - 4 && y < o.y + o.h + 4)) crossings++;
    }
    const score = out * 10 + crossings * 3 + 0.4 * Math.abs(Math.sin(a)) + (Math.abs(deg) === 90 ? 1 : 0);
    if (!best || score < best.score) best = { tail, score, out };
  }
  return { tail: best!.tail, out: best!.out };
}

function arrowShape(
  t: Target | undefined,
  tip0: Pt | undefined,
  from: Pt | undefined,
  w: number,
  space: Target,
  avoid: Target[],
  r: () => number,
): Shape {
  const size = Math.max(space.w, space.h);
  const reach = Math.min(Math.max(0.24 * size, 110), 300);
  const gap = t ? Math.max(10, 0.35 * t.h) : 0;
  const aim: Pt = tip0 ?? [t!.x + t!.w / 2, t!.y + t!.h / 2];
  const tail: Pt =
    from ?? (t ? arrowTail(t, space, avoid, reach, gap, w) : [aim[0] - reach * 0.8, aim[1] - reach * 0.6]);
  const tip: Pt = tip0 ?? edgeToward(t!, tail, gap);
  const dx = tip[0] - tail[0];
  const dy = tip[1] - tail[1];
  const len = Math.hypot(dx, dy) || 1;
  // a gentle curve, bowing to whichever side keeps the shaft on the card
  const ctrlFor = (sign: number): Pt => [
    tail[0] + dx / 2 - (dy / len) * sign * 0.16 * len,
    tail[1] + dy / 2 + (dx / len) * sign * 0.16 * len,
  ];
  const onCard = (q: Pt) => {
    const bulge: Pt = [(q[0] + (tail[0] + tip[0]) / 2) / 2, (q[1] + (tail[1] + tip[1]) / 2) / 2];
    return bulge[0] > space.x && bulge[0] < space.x + space.w && bulge[1] > space.y && bulge[1] < space.y + space.h;
  };
  let sign = r() < 0.5 ? -1 : 1;
  if (!onCard(ctrlFor(sign)) && onCard(ctrlFor(-sign))) sign = -sign;
  const ctrl = ctrlFor(sign);
  const wob = wobble(r, 1.3);
  const n = 60;
  const shaft: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const s = i / n;
    const a = (1 - s) * (1 - s);
    const b = 2 * (1 - s) * s;
    const c = s * s;
    const x = a * tail[0] + b * ctrl[0] + c * tip[0];
    const y = a * tail[1] + b * ctrl[1] + c * tip[1];
    const nrm = Math.min(3, 0.008 * len) * wob(s) * Math.sin(Math.PI * s);
    shaft.push([x - (dy / len) * nrm, y + (dx / len) * nrm]);
  }
  // the head: two strokes back from the tip along the shaft's end direction
  const [ex, ey] = shaft[n];
  const [px, py] = shaft[n - 4];
  const dir = Math.atan2(ey - py, ex - px);
  const head = Math.min(Math.max(0.2 * len, 18), 46);
  const barb = (sign: number, jit: number): Pt[] => {
    const a = dir + Math.PI + (sign * ((27 + jit) * Math.PI)) / 180;
    const end: Pt = [ex + head * Math.cos(a), ey + head * Math.sin(a)];
    const pts: Pt[] = [];
    for (let i = 0; i <= 12; i++) {
      const s = i / 12;
      pts.push([end[0] + (ex - end[0]) * s, end[1] + (ey - end[1]) * s + 0.8 * Math.sin(Math.PI * s) * sign]);
    }
    return pts;
  };
  const b1 = barb(1, (r() - 0.5) * 8);
  const b2 = barb(-1, (r() - 0.5) * 8);
  const ws = (pts: Pt[], wi = w) => pts.map((_, i) => taper(i / (pts.length - 1), wi, 0.1, 0.15));
  return {
    strokes: [
      { pts: shaft, widths: shaft.map((_, i) => taper(i / n, w, 0.06, 0.04)), span: [0, 0.7] },
      { pts: b1, widths: ws(b1).reverse(), span: [0.7, 0.85] },
      { pts: b2, widths: ws(b2).reverse(), span: [0.85, 1] },
    ],
    cap: "round",
  };
}

/** The mark's strokes in its space's pixels at rest, or undefined without a target. */
export function markShape(p: MarkProps, space: Target, seed: number): Shape | undefined {
  const r = rng(seed);
  const scale = 1;
  const map = (f: [number, number, number, number]): Target => ({
    x: space.x + f[0] * space.w,
    y: space.y + f[1] * space.h,
    w: f[2] * space.w,
    h: f[3] * space.h,
  });
  const t = p.target ? map(p.target) : undefined;
  const pt = (f?: [number, number]): Pt | undefined =>
    f ? [space.x + f[0] * space.w, space.y + f[1] * space.h] : undefined;
  if (p.kind === "arrow") {
    if (!t && !p.to) return undefined;
    const w = p.width ?? MARK.width.arrow * scale;
    const avoid = (p.avoid ?? []).map(map);
    return arrowShape(t, pt(p.to), pt(p.from), w, space, avoid, r);
  }
  if (!t) return undefined;
  switch (p.kind) {
    case "circle":
      return circleShape(
        t,
        p.width ?? MARK.width.circle * scale,
        (p.avoid ?? []).map(map),
        { space, ...(p.textH ? { textH: p.textH * space.h } : {}) },
        r,
      );
    case "underline":
      return underlineShape(
        t,
        p.width ?? MARK.width.underline * scale,
        space,
        r,
        p.textH ? p.textH * space.h : undefined,
      );
    case "box":
      return boxShape(t, p.width ?? MARK.width.box * scale, space, r, p.textH ? p.textH * space.h : undefined);
    case "highlight":
      return highlightShape(t, r);
  }
}

/** The stroke up to arc-length fraction `f` (the last point interpolated). */
export function trimStroke(pts: Pt[], widths: number[], f: number): { pts: Pt[]; widths: number[] } {
  if (f >= 1) return { pts, widths };
  if (f <= 0 || pts.length < 2) return { pts: [], widths: [] };
  const cum = [0];
  for (let i = 1; i < pts.length; i++)
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const want = f * cum[cum.length - 1];
  const out: Pt[] = [pts[0]];
  const ow: number[] = [widths[0]];
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] <= want) {
      out.push(pts[i]);
      ow.push(widths[i]);
      continue;
    }
    const k = (want - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k]);
    ow.push(widths[i - 1] + (widths[i] - widths[i - 1]) * k);
    break;
  }
  return { pts: out, widths: ow };
}

/** A hand's speed along a stroke: quick off the mark, easing in to the end. */
const drawEase = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.pow(1 - t, 2.2) * (1 - 0.15 * t));

/** The mark's fractions of the card's shown part, as fractions of what is in view (the card zoomed to its marks). */
function inView(p: MarkProps, v: [number, number, number, number]): MarkProps {
  if (v[0] === 0 && v[1] === 0 && v[2] === 1 && v[3] === 1) return p;
  const box = (b: [number, number, number, number]): [number, number, number, number] => [
    (b[0] - v[0]) / v[2],
    (b[1] - v[1]) / v[3],
    b[2] / v[2],
    b[3] / v[3],
  ];
  const pt = (q: [number, number]): [number, number] => [(q[0] - v[0]) / v[2], (q[1] - v[1]) / v[3]];
  return {
    ...p,
    ...(p.target ? { target: box(p.target) } : {}),
    ...(p.to ? { to: pt(p.to) } : {}),
    ...(p.from ? { from: pt(p.from) } : {}),
    ...(p.avoid ? { avoid: p.avoid.map(box) } : {}),
    ...(p.textH ? { textH: p.textH / v[3] } : {}),
  };
}

const shapes = new WeakMap<object, { key: string; shape: Shape | undefined }>();
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The mark's ops at composition time `tMs`: one stroke op, or none. */
export function markOps(
  e: { startMs: number; endMs: number; props: Record<string, unknown> },
  where: { z: number; layer: string; entry: number },
  tMs: number,
  c: CardContext,
): Op[] {
  if (tMs < e.startMs || tMs >= e.endMs) return [];
  const p = e.props as unknown as MarkProps;
  const card = p.card ? cardState(p.card, tMs, c) : null;
  if (p.card && !card) return [];
  // the space: the card at rest (its box), or the frame
  const space = card ? card.box : { x: 0, y: 0, w: c.width, h: c.height };
  const view = card?.view ?? [0, 0, 1, 1];
  const key = JSON.stringify([space, view.map((v) => Math.round(v * 1e4))]);
  let hit = shapes.get(e.props);
  if (hit?.key !== key) {
    const seed = hashSeed(`${p.kind}|${e.startMs}|${JSON.stringify(p.target ?? p.to ?? [])}`);
    hit = { key, shape: markShape(inView(p, view), space, seed) };
    shapes.set(e.props, hit);
  }
  const shape = hit.shape;
  if (!shape) return [];
  const t = (tMs - e.startMs) / 1000;
  const drawS = p.draw ?? MARK.draw[p.kind];
  const prog = drawS > 0 ? drawEase(t / drawS) : 1;
  const toFrame = (q: Pt): Pt => (card ? cardPoint(card, (q[0] - space.x) / space.w, (q[1] - space.y) / space.h) : q);
  const k = card ? card.scale : 1;
  const paths: StrokePath[] = [];
  for (const s of shape.strokes) {
    const f = (prog - s.span[0]) / (s.span[1] - s.span[0]);
    const { pts, widths } = trimStroke(s.pts, s.widths, f);
    if (pts.length < 2) continue;
    const flat: number[] = [];
    for (const q of pts) {
      const [x, y] = toFrame(q);
      flat.push(r2(x), r2(y));
    }
    const ws = widths.map((w) => r2(w * k));
    const constant = ws.every((w) => w === ws[0]);
    paths.push({ points: flat, width: ws[0], ...(constant ? {} : { widths: ws }) });
  }
  if (!paths.length) return [];
  const ownEnd = !p.card || e.endMs < p.card.endMs - 1;
  const exit = ownEnd ? Math.max(0, Math.min(1, (e.endMs - tMs) / 1000 / MARK.exitS)) : 1;
  const opacity = (card ? card.opacity : 1) * exit;
  if (opacity <= 0) return [];
  const hl = p.kind === "highlight";
  const light = p.light !== false;
  const op: StrokeOp = {
    kind: "stroke",
    z: where.z,
    layer: where.layer,
    component: "mark",
    entry: where.entry,
    paths,
    color: p.color ?? (hl ? (light ? MARK.highlight.color : MARK.highlight.darkColor) : MARK.color),
    opacity: r2(opacity * (hl ? (light ? MARK.highlight.opacity : MARK.highlight.darkOpacity) : 1)),
    cap: shape.cap,
    ...(hl && light ? { blend: "multiply" } : {}),
    ...(hl ? {} : { shadow: { ...MARK.shadow } }),
  };
  return [op];
}
