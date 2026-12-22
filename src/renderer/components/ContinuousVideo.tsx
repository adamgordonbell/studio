import React from "react";
import { AbsoluteFill, interpolate, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { SrcVideo } from "../SrcVideo";
import type { Grade } from "../grade";
import type { VideoSplitLayout } from "../../types/composition";
import type { FaceBounds, CameraDirective, SwitchDir } from "../../types/timeline";
import { faceObjectPosition, faceObjectPositionStack, faceTargetX } from "../face-frame";
import { fullFrameCamera } from "../../compositor/video-geometry";
import { useTheme } from "../ThemeContext";
import { frameToMs, msToFrame } from "../utils";
import { STILL, useMotionBlur } from "../motion-blur";
import { incomingMotion, inWindow, outgoingMotion, switchVelocity } from "../../compositor/switch-geometry";
import { incomingTrim, planSwitches, type SegmentTiming, type SwitchPhase } from "../switch-runs";
import { isSmearType, smearPlace, smearProgress, smearStrength } from "../../compositor/whip";

/** A shot's offset (fractions of the frame, src/compositor/switch-geometry.ts) as a CSS transform. */
function shift(dir: SwitchDir | undefined, at: { x: number; y: number }): string {
  return dir === "up" || dir === "down" ? `translateY(${at.y * 100}%)` : `translateX(${at.x * 100}%)`;
}

/** A whip or zoom (src/compositor/whip.ts), roughly: the shot's shift or scale, its opacity and a plain CSS blur.
 *  Only the native renderer draws the sub-frame smear and the flash. */
function smearStyle(phase: SwitchPhase, absoluteFrame: number, role: "outgoing" | "incoming"): React.CSSProperties {
  const m = smearPlace(phase, absoluteFrame, role);
  const bell = smearStrength(phase, smearProgress(phase, absoluteFrame));
  return {
    transform: `translate(${m.dx * 100}%, ${m.dy * 100}%) scale(${m.scale})`,
    opacity: m.opacity,
    ...(bell > 0 ? { filter: `blur(${(bell * 24).toFixed(1)}px)` } : {}),
  };
}

/** Style of the incoming shot: fading up, or moving in from the edge opposite its direction. */
function incomingStyle(phase: SwitchPhase, absoluteFrame: number): React.CSSProperties {
  if (isSmearType(phase.type)) return smearStyle(phase, absoluteFrame, "incoming");
  const m = incomingMotion(phase, absoluteFrame);
  if (m.opacity !== undefined) return { opacity: m.opacity };
  return { transform: shift(phase.dir, m) };
}

/** Style of the outgoing shot: pushed out ahead of the incoming one, or left alone (fade, slide). */
function outgoingStyle(phase: SwitchPhase, absoluteFrame: number): React.CSSProperties {
  if (isSmearType(phase.type))
    return inWindow(phase, absoluteFrame) ? smearStyle(phase, absoluteFrame, "outgoing") : {};
  if (phase.type !== "push") return {};
  return { transform: shift(phase.dir, outgoingMotion(phase, absoluteFrame)) };
}

/** Compute layout styles for a video segment. */
function computeStyles(
  props: Record<string, unknown>,
  timeMs: number,
  seamPunch?: number,
): { wrapperStyle: React.CSSProperties; videoStyle: React.CSSProperties } {
  const layout = props.layout as "full" | VideoSplitLayout;
  const faceBounds = props.faceBounds as FaceBounds | undefined;

  let wrapperStyle: React.CSSProperties;
  let videoStyle: React.CSSProperties;

  if (typeof layout === "object") {
    if ("widthFrac" in layout) {
      const objectPosition = faceObjectPosition(
        faceBounds,
        layout.widthFrac,
        faceTargetX(layout.side, layout.widthFrac, layout.coveredFrac),
      );
      wrapperStyle = {
        position: "absolute",
        top: 0,
        left: layout.side === "left" ? 0 : undefined,
        right: layout.side === "right" ? 0 : undefined,
        width: `${layout.widthFrac * 100}%`,
        height: "100%",
        overflow: "hidden",
      };
      videoStyle = { width: "100%", height: "100%", objectPosition };
    } else {
      const objectPosition = faceObjectPositionStack(faceBounds, layout.heightFrac);
      wrapperStyle = {
        position: "absolute",
        left: 0,
        top: layout.side === "top" ? 0 : undefined,
        bottom: layout.side === "bottom" ? 0 : undefined,
        width: "100%",
        height: `${layout.heightFrac * 100}%`,
        overflow: "hidden",
      };
      videoStyle = { width: "100%", height: "100%", objectPosition };
    }
  } else {
    // the camera: the script's zoom, the directive's punch-in and the seam punch about its origin
    // (src/compositor/video-geometry.ts, shared with the draw-list evaluator)
    const cam = fullFrameCamera(props, timeMs, seamPunch);
    wrapperStyle = {
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      transform: `scale(${cam.scale})`,
      transformOrigin: `${cam.originX}% ${cam.originY}%`,
    };
    // a recording wider than the frame: the part shown is the part around the face
    videoStyle = {
      width: "100%",
      height: "100%",
      ...(cam.objectPosition ? { objectPosition: cam.objectPosition } : {}),
    };
  }

  return { wrapperStyle, videoStyle };
}

/**
 * A contiguous source run: one video element covering multiple layout/camera segments.
 * CSS-only transitions within the run, no remounting. `runStartFrame` is the absolute frame this
 * element's Sequence starts on and `trimBefore` the source frame it shows there; `outgoing` and
 * `incoming` are the switch transitions at its end and its start, when they are not cuts.
 */
const VideoRun: React.FC<{
  segments: Record<string, unknown>[];
  segmentTimings: SegmentTiming[];
  runStartFrame: number;
  trimBefore: number;
  outgoing?: SwitchPhase;
  incoming?: SwitchPhase;
}> = ({ segments, segmentTimings, runStartFrame, trimBefore, outgoing, incoming }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  // Global composition time = local frame time offset by where this run starts
  const absoluteFrame = frame + runStartFrame;
  const timeMs = frameToMs(absoluteFrame, fps);
  // A sliding shot is blurred on its own (the one under it stays put); a push blurs both together
  // (ContinuousVideo), so a per-shot blur here would leave a soft dark seam where they meet.
  const blur = useMotionBlur(
    incoming?.type === "slide" ? switchVelocity(incoming, absoluteFrame, width, height) : STILL,
  );

  // Active segment within this run: the last one starting at or before this frame (frame-based to
  // align with Remotion Sequence boundaries and avoid 1-frame rounding gaps); the first one before
  // it starts (an incoming transition draws the first segment early) and the last one after it ends
  // (the outgoing run holds through the transition).
  let activeIdx = 0;
  for (let i = 0; i < segmentTimings.length; i++) {
    if (absoluteFrame >= msToFrame(segmentTimings[i].startMs, fps)) activeIdx = i;
  }

  const props = segments[activeIdx];
  const src = props.src as string;

  // Layout transition: interpolate between adjacent layouts over TRANSITION_FRAMES
  const TRANSITION_FRAMES = 15;
  const theme = useTheme();
  let { wrapperStyle, videoStyle } = computeStyles(props, timeMs, theme.seamPunch);

  if (activeIdx > 0) {
    const prevLayout = segments[activeIdx - 1].layout as "full" | VideoSplitLayout;
    const currLayout = props.layout as "full" | VideoSplitLayout;
    const segStartFrame = msToFrame(segmentTimings[activeIdx].startMs, fps);
    const framesInto = absoluteFrame - segStartFrame;

    if (framesInto < TRANSITION_FRAMES) {
      const t = interpolate(framesInto, [0, TRANSITION_FRAMES], [0, 1], { extrapolateRight: "clamp" });
      const faceBounds = props.faceBounds as FaceBounds | undefined;
      const camera = props.camera as CameraDirective | undefined;

      // Split → full: expand width, interpolate face position and zoom
      if (typeof prevLayout === "object" && "widthFrac" in prevLayout && currLayout === "full") {
        const widthFrac = prevLayout.widthFrac + (1 - prevLayout.widthFrac) * t;
        const covered = (prevLayout.coveredFrac ?? 0) * (1 - t);
        const objectPosition = faceObjectPosition(
          faceBounds,
          Math.min(widthFrac, 0.99),
          faceTargetX(prevLayout.side, widthFrac, covered),
        );
        const cameraZoom = camera?.zoom ?? 1;
        const zoom = 1 + (cameraZoom - 1) * t;

        wrapperStyle = {
          position: "absolute",
          top: 0,
          left: prevLayout.side === "left" ? 0 : undefined,
          right: prevLayout.side === "right" ? 0 : undefined,
          width: `${widthFrac * 100}%`,
          height: "100%",
          overflow: "hidden",
          transform: zoom !== 1 ? `scale(${zoom})` : undefined,
          transformOrigin: camera?.origin ?? "center 40%",
        };
        videoStyle = { width: "100%", height: "100%", objectPosition };
      }

      // Full → split: shrink width, interpolate face position and zoom
      if (typeof currLayout === "object" && "widthFrac" in currLayout && prevLayout === "full") {
        const widthFrac = 1 - (1 - currLayout.widthFrac) * t;
        const covered = (currLayout.coveredFrac ?? 0) * t;
        const objectPosition = faceObjectPosition(
          faceBounds,
          Math.min(widthFrac, 0.99),
          faceTargetX(currLayout.side, widthFrac, covered),
        );
        const prevCamera = segments[activeIdx - 1].camera as CameraDirective | undefined;
        const prevZoom = prevCamera?.zoom ?? 1;
        const zoom = prevZoom + (1 - prevZoom) * t;

        wrapperStyle = {
          position: "absolute",
          top: 0,
          left: currLayout.side === "left" ? 0 : undefined,
          right: currLayout.side === "right" ? 0 : undefined,
          width: `${widthFrac * 100}%`,
          height: "100%",
          overflow: "hidden",
          transform: zoom !== 1 ? `scale(${zoom})` : undefined,
          transformOrigin: prevCamera?.origin ?? "center 40%",
        };
        videoStyle = { width: "100%", height: "100%", objectPosition };
      }
    }
  }

  const switchStyle = {
    ...(outgoing ? outgoingStyle(outgoing, absoluteFrame) : {}),
    ...(incoming ? incomingStyle(incoming, absoluteFrame) : {}),
  };

  return (
    <AbsoluteFill style={{ ...switchStyle, ...blur.style }}>
      {blur.defs}
      <div style={wrapperStyle}>
        <SrcVideo
          src={staticFile(src)}
          grade={props.grade as Grade | undefined}
          muted
          style={videoStyle}
          objectFit="cover"
          trimBefore={trimBefore}
        />
      </div>
    </AbsoluteFill>
  );
};

export const ContinuousVideo: React.FC<{
  segments: Record<string, unknown>[];
  segmentTimings: SegmentTiming[];
  /** the composition's length: the last run stays up through its last frame */
  durationMs?: number;
}> = ({ segments, segmentTimings, durationMs }) => {
  const { fps, width, height } = useVideoConfig();
  const frame = useCurrentFrame();

  // Runs (contiguous source playback), their frame windows and the switch transitions between
  // them (src/renderer/switch-runs.ts)
  const { runs, frames, phases } = planSwitches(segments, segmentTimings, fps, durationMs);

  // A push moves both shots as one, so it is blurred as one: on the layer holding both, which keeps
  // the seam between them clean. Only the push running at this frame counts (windows don't overlap).
  const push = phases.find((ph) => ph?.type === "push" && inWindow(ph, frame));
  const pushBlur = useMotionBlur(push ? switchVelocity(push, frame, width, height) : STILL);

  // Single run — no cuts, use original single-element behavior (no Sequence overhead)
  if (runs.length === 1) {
    return (
      <VideoRun segments={segments} segmentTimings={segmentTimings} runStartFrame={0} trimBefore={frames[0].srcFrame} />
    );
  }

  return (
    <AbsoluteFill style={pushBlur.style}>
      {pushBlur.defs}
      {runs.map((run, ri) => {
        const incoming = phases[ri];
        const outgoing = phases[ri + 1];
        const from = frames[ri].startFrame + (incoming?.halfFrames ?? 0);
        const to = frames[ri].endFrame + (outgoing?.halfFrames ?? 0);
        if (to - from <= 0) return null;

        const runSegments = run.segIndices.map((i) => segments[i]);
        const runTimings = run.segIndices.map((i) => segmentTimings[i]);

        return (
          <Sequence key={ri} from={from} durationInFrames={to - from} premountFor={ri > 0 ? 30 : 0}>
            <VideoRun
              segments={runSegments}
              segmentTimings={runTimings}
              runStartFrame={from}
              trimBefore={frames[ri].srcFrame + (incoming?.halfFrames ?? 0)}
              outgoing={outgoing}
            />
          </Sequence>
        );
      })}
      {runs.map((run, ri) => {
        const incoming = phases[ri];
        if (!incoming) return null;
        const from = incoming.cutFrame - incoming.halfFrames;
        return (
          <Sequence key={`in-${ri}`} from={from} durationInFrames={2 * incoming.halfFrames} premountFor={30}>
            <VideoRun
              segments={run.segIndices.map((i) => segments[i])}
              segmentTimings={run.segIndices.map((i) => segmentTimings[i])}
              runStartFrame={from}
              trimBefore={Math.max(0, incomingTrim(frames[ri], incoming))}
              incoming={incoming}
            />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
