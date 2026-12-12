// An overlay's lifecycle at a frame: a spring entrance over its first frames and a linear fade into its last.
// Lifted out of src/renderer/utils.ts (useTransition), which turns it into CSS; pure, so the draw-list evaluator
// reads the same numbers.

import { ramp } from "./ease";
import { msToFrame } from "./frames";
import { SPRING } from "../planner/policy";
import { spring, type SpringConfig } from "./spring";

export interface TransitionTiming {
  enterSpring?: SpringConfig;
  enterFrames?: number;
  exitFrames?: number;
  minFrames?: number;
}

/** Enter (0→1, a spring over the first frames), exit (1→0, a linear fade into the last) at a frame. */
export function transitionAt(
  frame: number,
  fps: number,
  durationMs: number,
  config?: TransitionTiming,
): { enter: number; exit: number } {
  const durationInFrames = msToFrame(durationMs, fps) || 0;
  const enterFrames = config?.enterFrames ?? 15;
  const exitFrames = config?.exitFrames ?? 15;
  const minFrames = config?.minFrames ?? 30;
  const enter = spring({ frame, fps, config: config?.enterSpring ?? SPRING.panel, durationInFrames: enterFrames });
  if (durationInFrames < minFrames) return { enter, exit: 1 };
  return { enter, exit: ramp(frame, [durationInFrames - exitFrames, durationInFrames], [1, 0]) };
}
