// The PiP's numbers at a frame: entrance and exit progress, and the face-centred crops. Lifted out of
// src/renderer/components/PipLayer.tsx, which lays them out as CSS; the draw-list evaluator turns them into rects.

import type { PipTransition } from "../types/composition";
import { STILL, velocityAt, type Velocity } from "./blur";
import { easeInCubic, easeInOutCubic, easeOutCubic, ramp } from "./ease";
import { msToFrame } from "./frames";

/** PIP size as fraction of output width */
export const PIP_FRAC = 0.21;
/** `scale` grows from this to 1 about its corner. */
export const SCALE_FROM = 0.85;
/** How long a PiP takes to glide to a new corner. */
export const MOVE_S = 0.45;
/** The host's camera is 16:9; face bounds are fractions of it. */
export const SOURCE_ASPECT = 16 / 9;
/** Where the face's centre sits in a zoomed PiP, down from the top: a little high, for headroom. */
export const FACE_Y = 0.5;

/**
 * Entrance and exit progress for this entry at a frame: 0→1 over `enter` from its first frame, 1→0
 * over `exit` into its last. Both are stamped by the planner only where the PiP really appears or
 * disappears; an entry the PiP carries into (a layout change under it) has neither and holds at 1.
 * `durationInFrames` is the entry's own length (entryFrames' lengthFrames); past it the exit is over.
 */
export function pipPhaseAt(
  frame: number,
  enter: PipTransition | undefined,
  exit: PipTransition | undefined,
  fps: number,
  durationInFrames: number,
): { t: number; opacity: number } {
  let enterFrames = enter ? msToFrame(enter.durationMs, fps) : 0;
  let exitFrames = exit ? msToFrame(exit.durationMs, fps) : 0;
  // A short entry shares its frames between the two rather than overlapping them
  if (enterFrames + exitFrames > durationInFrames) {
    const scale = durationInFrames / (enterFrames + exitFrames);
    enterFrames = Math.floor(enterFrames * scale);
    exitFrames = Math.floor(exitFrames * scale);
  }
  const enterT = enterFrames > 0 ? ramp(frame, [0, enterFrames], [0, 1], easeOutCubic) : 1;
  const exitT =
    exitFrames > 0 ? ramp(frame, [durationInFrames - exitFrames, durationInFrames], [1, 0], easeInCubic) : 1;
  return { t: Math.min(enterT, exitT), opacity: enterT * exitT };
}

/** Where the picture sits inside the PiP's box, px from the box's top-left. */
export interface CropBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Face {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Cover-fit `zoom`x, placed so the face sits centred (and a little high), clamped to the frame. */
export function zoomedCrop(w: number, h: number, zoom: number, fb: Face): CropBox {
  const cover = Math.max(w / SOURCE_ASPECT, h); // rendered height at zoom 1
  const vh = cover * zoom;
  const vw = vh * SOURCE_ASPECT;
  const fx = (fb.x + fb.width / 2) * vw;
  const fy = (fb.y + fb.height / 2) * vh;
  const left = Math.min(0, Math.max(w - vw, w / 2 - fx));
  const top = Math.min(0, Math.max(h - vh, h * FACE_Y - fy));
  return { left, top, width: vw, height: vh };
}

/** The face's framing partway through a region's move: between its fit at the move's two ends, as far along as
 * the box's size is (so the picture always covers the box: both ends do, and the box is between them). */
export function movingCrop(
  w: number,
  h: number,
  zoom0: number,
  zoom1: number,
  fb: Face,
  move: { from: { w: number; h: number }; to: { w: number; h: number } },
  outW: number,
  outH: number,
): CropBox {
  const w0 = move.from.w * outW,
    h0 = move.from.h * outH;
  const w1 = move.to.w * outW,
    h1 = move.to.h * outH;
  const dw = w1 - w0,
    dh = h1 - h0;
  if (Math.abs(dw) < 0.5 && Math.abs(dh) < 0.5) return zoomedCrop(w, h, zoom1, fb);
  const p = Math.max(0, Math.min(1, Math.abs(dw) >= Math.abs(dh) ? (w - w0) / dw : (h - h0) / dh));
  const a = zoomedCrop(w0, h0, zoom0, fb);
  const b = zoomedCrop(w1, h1, zoom1, fb);
  const mix = (k: keyof CropBox) => a[k] + (b[k] - a[k]) * p;
  return { left: mix("left"), top: mix("top"), width: mix("width"), height: mix("height") };
}

/** The PiP's corner placement, as fractions of the frame (PipLayer's `top: 2.45%` and friends). */
export const PIP_INSET = { top: 0.0245, bottom: 0.0435, side: 0.0485 };

/** A corner PiP's top-left when it rests at `pos` (tl|tr|bl|br), as the corner glide measures it. */
export function pipCorner(
  pos: string,
  outW: number,
  outH: number,
  pipW: number,
  pipH: number,
): { x: number; y: number } {
  return {
    x: pos.includes("r") ? outW * (1 - PIP_INSET.side) - pipW : outW * PIP_INSET.side,
    y: pos.includes("t") ? outH * PIP_INSET.top : outH * (1 - PIP_INSET.bottom) - pipH,
  };
}

/** The corner PiP's border (inside its size: box-sizing border-box) and shadow. */
export const PIP_BORDER = { width: 3, color: "rgba(255,255,255,0.15)" } as const;
export const PIP_SHADOW = { dx: 0, dy: 4, blur: 24, color: "rgba(0,0,0,0.5)" } as const;

/** A corner PiP's border-radius by the theme's shape. */
export function pipShapeRadius(shape: "wide" | "square" | "circle"): string {
  return shape === "circle" ? "50%" : shape === "square" ? "12%" : "6.3%";
}

/** The PiP's size in px: its region's box, or the corner PiP's 21% (of the height too when wide, else square). */
export function pipSize(
  box: { w: number; h: number } | null,
  shape: "wide" | "square" | "circle",
  outW: number,
  outH: number,
): { pipW: number; pipH: number } {
  const pipW = box ? Math.round(box.w * outW) : Math.round(outW * PIP_FRAC);
  const pipH = box ? Math.round(box.h * outH) : shape === "wide" ? Math.round(outH * PIP_FRAC) : pipW;
  return { pipW, pipH };
}

/** Where the picture is held in an unzoomed PiP: on the face's centre (to a tenth of a percent), else a little high. */
export function pipObjectPosition(fb: Face | undefined): string {
  return fb
    ? `${((fb.x + fb.width / 2) * 100).toFixed(1)}% ${((fb.y + fb.height / 2) * 100).toFixed(1)}%`
    : "center 20%";
}

/** A region's place in the frame, as fractions of it. */
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The PiP box's own motion this frame. As CSS it is `translate(glide) scale(scale) translateX(slideX)` about
 *  `origin`: the scale and the slide never come together (an entry has one entrance type). */
export interface PipMotion {
  /** the entrance's or exit's opacity; undefined when the box's opacity is left alone */
  opacity?: number;
  scale: number;
  /** the scale's origin, fractions of the box */
  origin: { x: number; y: number };
  /** a slide in from (out to) the PiP's own side edge, px */
  slideX: number;
  /** a corner change: the offset back toward the old corner, px; null when it is not gliding */
  glide: { x: number; y: number } | null;
  /** how far the box moves this frame (px), for the motion blur */
  velocity: Velocity;
  /** false: `blur=off` on the entrance in progress */
  blur: boolean;
}

/**
 * The PiP box's motion at `frame` of its entry: the entrance and exit (scale about its corner or, in a region,
 * its centre; fade; slide), the glide from another corner (`moveFrom`), and how fast it moves for the motion
 * blur: its free corner under a scale, its whole box under a slide or a glide, a region's edges while its slide
 * moves or reshapes it (`region.prev`/`next`: the box a frame before and after).
 */
export function pipMotionAt(o: {
  frame: number;
  fps: number;
  durationInFrames: number;
  enter: PipTransition | undefined;
  exit: PipTransition | undefined;
  pos: string;
  moveFrom: string | undefined;
  pipW: number;
  pipH: number;
  outW: number;
  outH: number;
  region: { box: Box; prev: Box; next: Box } | null;
}): PipMotion {
  const { frame, fps, durationInFrames, enter, exit, pos, pipW, pipH, outW, outH, region } = o;
  const phaseAt = (f: number): number => pipPhaseAt(f, enter, exit, fps, durationInFrames).t;
  const { t, opacity } = pipPhaseAt(frame, enter, exit, fps, durationInFrames);
  // One entry's entrance and exit share a type (the planner stamps both from the same pip-anim)
  const type = t < 1 ? (enter?.type ?? exit?.type) : undefined;
  const atTop = pos.startsWith("t");
  const atRight = pos.endsWith("r");
  const m: PipMotion = {
    scale: 1,
    origin: { x: 0.5, y: 0.5 },
    slideX: 0,
    glide: null,
    velocity: STILL,
    blur: (t < 1 ? (enter?.blur ?? exit?.blur) : undefined) !== false,
  };
  if (type === "scale") {
    m.opacity = opacity;
    m.scale = SCALE_FROM + (1 - SCALE_FROM) * t;
    m.origin = region ? { x: 0.5, y: 0.5 } : { x: atRight ? 1 : 0, y: atTop ? 0 : 1 };
    const grow = (1 - SCALE_FROM) * velocityAt(phaseAt, frame);
    m.velocity = { dx: grow * pipW, dy: grow * pipH };
  } else if (type === "fade") {
    m.opacity = opacity;
  } else if (type === "slide") {
    // in from (and out to) its own side edge, just past the frame
    const offscreen = pipW * 1.35;
    m.slideX = (atRight ? 1 : -1) * offscreen * (1 - t);
    m.velocity = { dx: offscreen * velocityAt(phaseAt, frame), dy: 0 };
  }
  // A corner change: glide from the old corner (moveFrom) over MOVE_S, eased. (A region's box moves with its
  // slide instead.)
  if (o.moveFrom && o.moveFrom !== pos && !region) {
    const from = pipCorner(o.moveFrom, outW, outH, pipW, pipH);
    const to = pipCorner(pos, outW, outH, pipW, pipH);
    const moveFrames = Math.round(MOVE_S * fps);
    const k = 1 - easeInOutCubic(Math.min(1, frame / moveFrames));
    if (k > 0) {
      m.glide = { x: (from.x - to.x) * k, y: (from.y - to.y) * k };
      const dk = 1 / moveFrames;
      m.velocity = { dx: (to.x - from.x) * dk * 1.5, dy: (to.y - from.y) * dk * 1.5 };
    }
  }
  // A hole moving or reshaping (a slide's transition, a click): blur by how fast its edges move this frame
  if (region) {
    const { prev, next } = region;
    const edge = (a0: number, s0: number, a1: number, s1: number) =>
      (Math.abs(a1 - a0) + Math.abs(a1 + s1 - (a0 + s0))) / 2 / 2; // the faster-moving edge's mean, per frame
    const rx = edge(prev.x, prev.w, next.x, next.w) * outW;
    const ry = edge(prev.y, prev.h, next.y, next.h) * outH;
    if (rx || ry) m.velocity = { dx: Math.max(Math.abs(m.velocity.dx), rx), dy: Math.max(Math.abs(m.velocity.dy), ry) };
  }
  return m;
}

/**
 * The theme's PiP framing (pipZoom, the seam punch) is for a PiP-sized camera. In a slide's hole it scales with the
 * hole's width: all of it at the corner PiP's 21%, none at full frame, in between while the hole morphs (so a
 * camera growing from the corner to the whole frame eases out of the punch-in instead of jumping).
 */
export function pipZoomFor(pipZoom: number, box: { w: number } | null): number {
  return box ? 1 + (pipZoom - 1) * Math.max(0, Math.min(1, (1 - box.w) / (1 - PIP_FRAC))) : pipZoom;
}

/** The slide's blur on a region's picture (`b`, a fraction of the frame's width): the blur's radius in px, and the
 *  scale that keeps the blurred edge from showing what's behind. */
export function regionBlur(b: number, outW: number, pipW: number, pipH: number): { px: number; scale: number } {
  return { px: b * outW, scale: 1 + (4 * b * outW) / Math.min(pipW, pipH) };
}
