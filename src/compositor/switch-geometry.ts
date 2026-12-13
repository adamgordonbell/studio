// A camera-switch transition's motion at a frame: pure arithmetic on a SwitchPhase (src/renderer/switch-runs.ts),
// used by ContinuousVideo (as CSS) and the draw-list evaluator (as rects).

import type { SwitchDir } from "../types/timeline";
import type { SwitchPhase } from "../renderer/switch-runs";
import { easeInOutCubic, ramp } from "./ease";
import { velocityAt, type Velocity, STILL } from "./blur";

export function inWindow(phase: SwitchPhase, absoluteFrame: number): boolean {
  return absoluteFrame >= phase.cutFrame - phase.halfFrames && absoluteFrame < phase.cutFrame + phase.halfFrames;
}

/** 0→1 across the transition window at this absolute frame. */
export function switchProgress(phase: SwitchPhase, absoluteFrame: number): number {
  const from = phase.cutFrame - phase.halfFrames;
  const p = ramp(absoluteFrame, [from, from + 2 * phase.halfFrames], [0, 1]);
  return phase.type === "fade" ? p : easeInOutCubic(p);
}

/** Where a shot sits when it has moved `fraction` of the frame in `dir`: fractions of the frame's width and height. */
export function switchOffset(dir: SwitchDir | undefined, fraction: number): { x: number; y: number } {
  switch (dir) {
    case "right":
      return { x: fraction, y: 0 };
    case "up":
      return { x: 0, y: -fraction };
    case "down":
      return { x: 0, y: fraction };
    case "left":
    default:
      return { x: -fraction, y: 0 };
  }
}

/** The incoming shot: its opacity (a fade) or where it sits, moving in from the edge opposite its direction. */
export function incomingMotion(phase: SwitchPhase, absoluteFrame: number): { opacity?: number; x: number; y: number } {
  const p = switchProgress(phase, absoluteFrame);
  if (phase.type === "fade") return { opacity: p, x: 0, y: 0 };
  return switchOffset(phase.dir, -(1 - p));
}

/** The outgoing shot: pushed out ahead of the incoming one, or left alone (fade, slide). */
export function outgoingMotion(phase: SwitchPhase, absoluteFrame: number): { x: number; y: number } {
  if (phase.type !== "push") return { x: 0, y: 0 };
  return switchOffset(phase.dir, switchProgress(phase, absoluteFrame));
}

/**
 * How far the moving shot travels during this frame (px), for the motion blur. A push moves both
 * shots together and a slide only the incoming one, each the whole frame along `dir` over the window.
 */
export function switchVelocity(phase: SwitchPhase, absoluteFrame: number, width: number, height: number): Velocity {
  if (phase.type === "fade" || phase.type === "whip" || phase.type === "zoom") return STILL; // whip, zoom: ./whip.ts
  if (phase.blur === false || !inWindow(phase, absoluteFrame)) return STILL;
  const vertical = phase.dir === "up" || phase.dir === "down";
  const v = velocityAt((f) => switchProgress(phase, f) * (vertical ? height : width), absoluteFrame);
  return vertical ? { dx: 0, dy: v } : { dx: v, dy: 0 };
}
