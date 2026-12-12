// The PiP's numbers at a frame: entrance and exit progress, and the face-centred crops. Lifted out of
// src/renderer/components/PipLayer.tsx, which lays them out as CSS; the draw-list evaluator turns them into rects.

import type { PipTransition } from "../types/composition";
import { easeInCubic, easeOutCubic, ramp } from "./ease";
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
