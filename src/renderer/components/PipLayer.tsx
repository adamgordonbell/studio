import React from "react";
import { SrcVideo } from "../SrcVideo";
import type { Grade } from "../grade";
import { staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { FaceBounds } from "../../types/timeline";
import type { PipTransition } from "../../types/composition";
import { useTheme } from "../ThemeContext";
import { exactSrcFrame } from "../utils";
import { scaleAt, seamPunchAt } from "../../zoom";
import type { ZoomSegment } from "../../types/timeline";
import { useMotionBlur } from "../motion-blur";
import { entryMs, regionAt, regionId, regionMoveAt, regionStyle } from "../../regions/regions";
import {
  PIP_BORDER,
  PIP_SHADOW,
  movingCrop,
  pipMotionAt,
  pipObjectPosition,
  pipShapeRadius,
  pipSize,
  pipZoomFor,
  regionBlur,
  zoomedCrop,
  type CropBox,
} from "../../compositor/pip-geometry";

/** A crop from src/compositor/pip-geometry.ts as the picture's CSS. */
const cropStyle = (c: CropBox): React.CSSProperties => ({ position: "absolute", ...c, maxWidth: "none" });

export const PipLayer: React.FC<Record<string, unknown>> = (props) => {
  const src = props.src as string;
  const fb = props.faceBounds as FaceBounds | undefined;
  // startMs: where the PiP starts in its video; atMs: where it starts in the composition, when a cut or a lip-sync
  // shift (src/pipeline.ts withSourceTime, applyPictureShifts) makes the two differ
  const startMs = (props.startMs as number) ?? 0;
  const atMs = (props.atMs as number | undefined) ?? startMs;
  const pos = (props.pos as string | undefined) ?? "tr";
  const enter = props.enter as PipTransition | undefined;
  const exit = props.exit as PipTransition | undefined;
  const { fps, width: outW, height: outH, durationInFrames: onFrames } = useVideoConfig();
  // what the exit is timed from: the entry's own length, one less than the frames it is on when it is carried onto
  // the composition's last frame (entryFrames, from CompositionRenderer)
  const durationInFrames = Math.min(onFrames, (props.lengthFrames as number | undefined) ?? onFrames);
  const frame = useCurrentFrame();
  const theme = useTheme();
  const trimFrame = exactSrcFrame(startMs, atMs, fps);
  const shape = theme.pipShape ?? "wide";
  // the seam punch: the framing in the circle toggles at every Descript seam
  const pipZoom =
    (theme.pipZoom ?? 1) *
    seamPunchAt(entryMs(atMs, frame, fps), props.seamsMs as number[] | undefined, theme.seamPunch);
  // the script's zoom verbs, when the camera is in a slide's region (planner/zoom.ts stampRegionZoom)
  const segs = props.zoomSegments as ZoomSegment[] | undefined;
  const verbZoom = segs?.length ? scaleAt(entryMs(atMs, frame, fps), segs) : 1;

  // pos=region:<id>: the PiP fills a hole the deck's slide leaves for it, at that hole's size, corners
  // and opacity this frame; it moves and fades with the slide (src/regions/regions.ts)
  const box = regionId(pos) !== undefined ? regionAt(props, frame, fps) : null;
  // the theme's framing scales with a hole's width (pipZoomFor)
  const zoomFor = (b: { w: number } | null): number => pipZoomFor(pipZoom, b);
  const zoom = zoomFor(box);
  const { pipW, pipH } = pipSize(box, shape, outW, outH);
  const borderRadius = pipShapeRadius(shape);
  const objectPosition = pipObjectPosition(fb);

  // The box's own motion (src/compositor/pip-geometry.ts pipMotionAt): the entrance and exit, the glide from
  // another corner, and how fast it moves, for the motion blur. Blurred only while it moves; a still PiP gets no
  // filter.
  const m = pipMotionAt({
    frame,
    fps,
    durationInFrames,
    enter,
    exit,
    pos,
    moveFrom: props.moveFrom as string | undefined,
    pipW,
    pipH,
    outW,
    outH,
    region: box
      ? { box, prev: regionAt(props, frame - 1, fps) ?? box, next: regionAt(props, frame + 1, fps) ?? box }
      : null,
  });
  const motion: React.CSSProperties = {};
  if (m.opacity !== undefined) motion.opacity = m.opacity;
  const transforms = [
    m.glide ? `translate(${m.glide.x}px, ${m.glide.y}px)` : "",
    m.scale !== 1 ? `scale(${m.scale})` : "",
    m.slideX ? `translateX(${m.slideX}px)` : "",
  ].filter(Boolean);
  if (transforms.length) motion.transform = transforms.join(" ");
  if (m.scale !== 1) motion.transformOrigin = `${m.origin.x * 100}% ${m.origin.y * 100}%`;
  const blur = useMotionBlur(m.velocity, m.blur);
  // ...and keep the face's framing smooth while it does: fit the face to where the move set out from and to where
  // it comes to rest, and go between the two as the box's size does. Fitting afresh every frame, the fit's clamp
  // to the picture's edge switches on and off partway, and the face lurches against the moving box.
  const move = box && pipZoom !== 1 && fb && box.fit !== "frame" ? regionMoveAt(props, frame, fps) : null;
  if (regionId(pos) !== undefined && !box) return null;
  const atTop = pos.startsWith("t");
  const atRight = pos.endsWith("r");
  const placement: React.CSSProperties = box
    ? { ...regionStyle(box, outW), width: pipW, height: pipH }
    : {
        position: "absolute",
        ...(atTop ? { top: "2.45%" } : { bottom: "4.35%" }),
        ...(atRight ? { right: "4.85%" } : { left: "4.85%" }),
        width: pipW,
        height: pipH,
        borderRadius,
        overflow: "hidden",
        boxShadow: `${PIP_SHADOW.dx} ${PIP_SHADOW.dy}px ${PIP_SHADOW.blur}px ${PIP_SHADOW.color}`,
        border: `${PIP_BORDER.width}px solid ${PIP_BORDER.color}`,
      };

  return (
    <div
      style={{
        ...placement,
        ...motion,
        // in a region the box's opacity is the slide's, times the entrance's
        ...(box && motion.opacity !== undefined ? { opacity: box.o * (motion.opacity as number) } : {}),
        ...blur.style,
      }}
    >
      {blur.defs}
      <SrcVideo
        src={staticFile(src)}
        grade={props.grade as Grade | undefined}
        muted
        trimBefore={trimFrame}
        // the zoomed crops are sized to the picture's own shape, so cover is the same as a stretch there
        objectFit="cover"
        style={{
          ...(box?.fit === "frame"
            ? // a window onto the full-frame video: it stays put while the region's box moves over it
              {
                position: "absolute" as const,
                left: -box.x * outW,
                top: -box.y * outH,
                width: outW,
                height: outH,
                maxWidth: "none",
              }
            : (zoom === 1 && !move) || !fb
              ? { width: "100%", height: "100%", objectPosition }
              : move
                ? cropStyle(movingCrop(pipW, pipH, zoomFor(move.from), zoomFor(move.to), fb, move, outW, outH))
                : cropStyle(zoomedCrop(pipW, pipH, zoom, fb))),
          // the slide's blur; scaled up a little so the blurred edge doesn't show what's behind
          ...(box?.b || verbZoom !== 1
            ? {
                ...(box?.b ? { filter: `blur(${regionBlur(box.b, outW, pipW, pipH).px}px)` } : {}),
                scale: String(verbZoom * (box?.b ? regionBlur(box.b, outW, pipW, pipH).scale : 1)),
                // push in on the face, as the full-frame camera does
                transformOrigin: fb && box?.fit !== "frame" ? objectPosition : "center 40%",
              }
            : {}),
        }}
      />
    </div>
  );
};
