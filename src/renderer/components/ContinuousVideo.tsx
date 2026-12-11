import React from "react";
import { AbsoluteFill, Easing, interpolate, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { SrcVideo } from "../SrcVideo";
import type { Grade } from "../grade";
import type { VideoSplitLayout } from "../../types/composition";
import type { FaceBounds, ZoomSegment, CameraDirective, SwitchDir } from "../../types/timeline";
import { faceObjectPosition, faceObjectPositionStack, faceTargetX } from "../face-frame";
import { scaleAt, seamPunchAt } from "../../zoom";
import { regionShownAt, type RegionKey } from "../../regions/regions";
import { useTheme } from "../ThemeContext";
import { frameToMs, msToFrame } from "../utils";
import { STILL, useMotionBlur, velocityAt, type Velocity } from "../motion-blur";
import { incomingTrim, planSwitches, type SegmentTiming, type SwitchPhase } from "../switch-runs";

function inWindow(phase: SwitchPhase, absoluteFrame: number): boolean {
  return absoluteFrame >= phase.cutFrame - phase.halfFrames && absoluteFrame < phase.cutFrame + phase.halfFrames;
}

const cubic = (t: number): number => t * t * t;
const easeInOutCubic = Easing.inOut(cubic);

/** 0→1 across the transition window at this absolute frame. */
function switchProgress(phase: SwitchPhase, absoluteFrame: number): number {
  const from = phase.cutFrame - phase.halfFrames;
  const p = interpolate(absoluteFrame, [from, from + 2 * phase.halfFrames], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return phase.type === "fade" ? p : easeInOutCubic(p);
}

/** Where a shot sits when it has moved the whole frame in `dir`. */
function offsetFor(dir: SwitchDir | undefined, fraction: number): string {
  switch (dir) {
    case "right":
      return `translateX(${fraction * 100}%)`;
    case "up":
      return `translateY(${-fraction * 100}%)`;
    case "down":
      return `translateY(${fraction * 100}%)`;
    case "left":
    default:
      return `translateX(${-fraction * 100}%)`;
  }
}

/** Style of the incoming shot: fading up, or moving in from the edge opposite its direction. */
function incomingStyle(phase: SwitchPhase, absoluteFrame: number): React.CSSProperties {
  const p = switchProgress(phase, absoluteFrame);
  if (phase.type === "fade") return { opacity: p };
  return { transform: offsetFor(phase.dir, -(1 - p)) };
}

/** Style of the outgoing shot: pushed out ahead of the incoming one, or left alone (fade, slide). */
function outgoingStyle(phase: SwitchPhase, absoluteFrame: number): React.CSSProperties {
  if (phase.type !== "push") return {};
  const p = switchProgress(phase, absoluteFrame);
  return { transform: offsetFor(phase.dir, p) };
}

/**
 * How far the moving shot travels during this frame (px), for the motion blur. A push moves both
 * shots together and a slide only the incoming one, each the whole frame along `dir` over the window.
 */
function switchVelocity(phase: SwitchPhase, absoluteFrame: number, width: number, height: number): Velocity {
  if (phase.type === "fade" || phase.blur === false || !inWindow(phase, absoluteFrame)) return STILL;
  const vertical = phase.dir === "up" || phase.dir === "down";
  const v = velocityAt((f) => switchProgress(phase, f) * (vertical ? height : width), absoluteFrame);
  return vertical ? { dx: 0, dy: v } : { dx: v, dy: 0 };
}

/** Compute layout styles for a video segment. */
function computeStyles(
  props: Record<string, unknown>,
  timeMs: number,
  seamPunch?: number,
): { wrapperStyle: React.CSSProperties; videoStyle: React.CSSProperties } {
  const layout = props.layout as "full" | VideoSplitLayout;
  const zoomSegments = props.zoomSegments as ZoomSegment[] | undefined;
  const camera = props.camera as CameraDirective | undefined;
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
    // a slide with the camera in its region leaves the zoom to the camera while the region is on screen
    const yields = regionShownAt(props.pipRegionKeys as RegionKey[] | undefined, timeMs);
    const scale = !yields && zoomSegments && zoomSegments.length > 0 ? scaleAt(timeMs, zoomSegments) : 1;
    const cameraZoom = camera?.zoom ?? 1;
    const originStr = camera?.origin ?? "center 40%";
    const parts = originStr.replace(/%/g, "").split(/\s+/);
    const originX = parts[0] === "center" ? 50 : parseFloat(parts[0]);
    const originY = parts.length > 1 ? (parts[1] === "center" ? 50 : parseFloat(parts[1])) : 40;

    wrapperStyle = {
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      transform: `scale(${scale * cameraZoom * seamPunchAt(timeMs, props.seamsMs as number[] | undefined, seamPunch)})`,
      transformOrigin: `${originX}% ${originY}%`,
    };
    // a recording wider than the frame: the part shown is the part around the face
    const coverFrac = props.coverFrac as number | undefined;
    videoStyle = {
      width: "100%",
      height: "100%",
      ...(coverFrac ? { objectPosition: faceObjectPosition(faceBounds, coverFrac) } : {}),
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
}> = ({ segments, segmentTimings }) => {
  const { fps, width, height } = useVideoConfig();
  const frame = useCurrentFrame();

  // Runs (contiguous source playback), their frame windows and the switch transitions between
  // them (src/renderer/switch-runs.ts)
  const { runs, frames, phases } = planSwitches(segments, segmentTimings, fps);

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
              trimBefore={incomingTrim(frames[ri], incoming)}
              incoming={incoming}
            />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
