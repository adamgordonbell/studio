import React from "react";
import { spring, useCurrentFrame, useVideoConfig, interpolate } from "remotion";
import type { Token } from "../types/timeline";
import { SPRING } from "../planner/policy";
export { SPRING };

/** Convert milliseconds to frame number. */
export function msToFrame(ms: number, fps: number): number {
  return Math.round((ms / 1000) * fps);
}

/**
 * The source frame to start a piece of video on, not rounded: the piece sits at `startMs` in the composition and
 * shows its video's `sourceStartMs` there. Remotion starts it on the output frame nearest `startMs`, so the source
 * start moves by the same part of a frame. A tag handed a fractional start shows the camera frame on screen at that
 * instant (docs/render-performance.md § Reading the recordings): rounded to whole output frames, a 29.97 fps camera
 * under a 30 fps output showed the frame before or after it at some cuts, and lip sync applied this way missed by a
 * frame. Equal times give the whole frame msToFrame does.
 */
export function exactSrcFrame(sourceStartMs: number, startMs: number, fps: number): number {
  return msToFrame(startMs, fps) + ((sourceStartMs - startMs) / 1000) * fps;
}

/**
 * A start before the file's own: a recording with no cut whose first shot is planned a few frames before 0 has a
 * negative source start, and @remotion/media's <Video> and <Audio> refuse a negative `trimBefore` (OffthreadVideo
 * took one). Start the file `from` frames later, on `trimBefore`, a frame of its own: every frame that has a source
 * frame shows the one it did.
 */
export function leadIn(trimBefore: number | undefined): { from: number; trimBefore: number | undefined } {
  if (trimBefore === undefined || trimBefore >= 0) return { from: 0, trimBefore };
  const from = Math.ceil(-trimBefore);
  return { from, trimBefore: trimBefore + from };
}

/** Convert frame number to milliseconds. */
export function frameToMs(frame: number, fps: number): number {
  return (frame / fps) * 1000;
}

// --- Transition animation types ---

export type TransitionAnimation = "fade" | "slide-left" | "slide-right" | "slide-up" | "slide-down" | "scale" | "none";

interface TransitionConfig {
  enterSpring?: Parameters<typeof spring>[0]["config"];
  enterFrames?: number;
  exitFrames?: number;
  minFrames?: number;
  /** Entrance animation type (default: "fade") */
  enter?: TransitionAnimation;
  /** Exit animation type (default: "fade") */
  exit?: TransitionAnimation;
  /** Slide distance in pixels (default: 40) */
  slideDistance?: number;
  /** Slide distance in percent — overrides slideDistance when set */
  slidePercent?: number;
  /** Starting scale for "scale" animation (default: 0.5) */
  scaleFrom?: number;
}

interface TransitionResult {
  enter: number;
  exit: number;
  progress: number;
  style: React.CSSProperties;
}

/**
 * Compute CSS properties for a single animation phase.
 * Returns { opacity, transforms[] }.
 */
function phaseStyle(
  t: number,
  anim: TransitionAnimation,
  config: TransitionConfig,
): { opacity: number; transforms: string[] } {
  if (anim === "none") return { opacity: 1, transforms: [] };

  const opacity = t;

  switch (anim) {
    case "fade":
      return { opacity, transforms: [] };
    case "slide-left": {
      const d =
        config.slidePercent != null
          ? `${interpolate(t, [0, 1], [-config.slidePercent, 0])}%`
          : `${interpolate(t, [0, 1], [-(config.slideDistance ?? 40), 0])}px`;
      return { opacity, transforms: [`translateX(${d})`] };
    }
    case "slide-right": {
      const d =
        config.slidePercent != null
          ? `${interpolate(t, [0, 1], [config.slidePercent, 0])}%`
          : `${interpolate(t, [0, 1], [config.slideDistance ?? 40, 0])}px`;
      return { opacity, transforms: [`translateX(${d})`] };
    }
    case "slide-up": {
      const d =
        config.slidePercent != null
          ? `${interpolate(t, [0, 1], [config.slidePercent, 0])}%`
          : `${interpolate(t, [0, 1], [config.slideDistance ?? 40, 0])}px`;
      return { opacity, transforms: [`translateY(${d})`] };
    }
    case "slide-down": {
      const d =
        config.slidePercent != null
          ? `${interpolate(t, [0, 1], [-config.slidePercent, 0])}%`
          : `${interpolate(t, [0, 1], [-(config.slideDistance ?? 40), 0])}px`;
      return { opacity, transforms: [`translateY(${d})`] };
    }
    case "scale": {
      const s = interpolate(t, [0, 1], [config.scaleFrom ?? 0.5, 1]);
      return { opacity, transforms: [`scale(${s})`] };
    }
  }
}

/** Build a ready-to-apply CSS style from enter/exit values and animation config. */
function buildTransitionStyle(enter: number, exit: number, config: TransitionConfig): React.CSSProperties {
  const enterAnim = config.enter ?? "fade";
  const exitAnim = config.exit ?? "fade";

  const ep = phaseStyle(enter, enterAnim, config);
  const xp = phaseStyle(exit, exitAnim, config);

  const opacity = ep.opacity * xp.opacity;
  const transforms = [...ep.transforms, ...xp.transforms];

  const style: React.CSSProperties = { opacity };
  if (transforms.length > 0) {
    style.transform = transforms.join(" ");
  }
  return style;
}

/** Enter (0→1, a spring over the first frames), exit (1→0, a linear fade into the last) at a frame. */
function transitionAt(
  frame: number,
  fps: number,
  durationMs: number,
  config?: TransitionConfig,
): { enter: number; exit: number } {
  const durationInFrames = msToFrame(durationMs, fps) || 0;
  const enterSpring = config?.enterSpring ?? SPRING.panel;
  const enterFrames = config?.enterFrames ?? 15;
  const exitFrames = config?.exitFrames ?? 15;
  const minFrames = config?.minFrames ?? 30;

  const enter = spring({
    frame,
    fps,
    config: enterSpring,
    durationInFrames: enterFrames,
  });

  if (durationInFrames < minFrames) return { enter, exit: 1 };

  const exit = interpolate(frame, [durationInFrames - exitFrames, durationInFrames], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return { enter, exit };
}

/** Lifecycle hook: spring entrance + linear fade exit.
 *  Returns enter (0→1), exit (1→0), combined progress, and a ready-to-apply style. */
export function useTransition(durationMs: number, config?: TransitionConfig): TransitionResult {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { enter, exit } = transitionAt(frame, fps, durationMs, config);
  const style = buildTransitionStyle(enter, exit, config ?? {});
  return { enter, exit, progress: enter * exit, style };
}

/** Panel entrance + exit timing — shared by list/panel modes. */
export function usePanelTransition(durationMs: number): number {
  const { progress } = useTransition(durationMs);
  return progress;
}

/**
 * How much the panel progress changes during this frame (the central difference at ±½ frame): times
 * the distance a panel slides, the px it moves this frame, for its motion blur. Zero once it rests.
 */
export function usePanelVelocity(durationMs: number): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const at = (f: number): number => {
    const { enter, exit } = transitionAt(f, fps, durationMs);
    return enter * exit;
  };
  return at(frame + 0.5) - at(frame - 0.5);
}

/** Token reveal timing — shared by definition, sequence modes. */
export function useTokenReveal(
  token: Token,
  phraseStartMs: number,
): { tokenStartFrame: number; isRevealed: boolean; entrance: number } {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const tokenStartFrame = msToFrame(token.startMs - phraseStartMs, fps);
  const isRevealed = frame >= tokenStartFrame;
  const entrance = isRevealed
    ? spring({
        frame: Math.max(0, frame - tokenStartFrame),
        fps,
        config: SPRING.tokenReveal,
        durationInFrames: 8,
      })
    : 0;

  return { tokenStartFrame, isRevealed, entrance };
}
