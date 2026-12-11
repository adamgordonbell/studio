import React from "react";
import { SrcVideo } from "../SrcVideo";
import type { Grade } from "../grade";
import { Easing, interpolate, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { FaceBounds } from "../../types/timeline";
import type { PipTransition } from "../../types/composition";
import { useTheme } from "../ThemeContext";
import { exactSrcFrame, msToFrame } from "../utils";
import { scaleAt, seamPunchAt } from "../../zoom";
import type { ZoomSegment } from "../../types/timeline";
import { STILL, useMotionBlur, velocityAt, type Velocity } from "../motion-blur";
import { entryMs, regionAt, regionId, regionMoveAt, regionStyle } from "../../regions/regions";

/** PIP size as fraction of output width */
const PIP_FRAC = 0.21;
/** `scale` grows from this to 1 about its corner. */
const SCALE_FROM = 0.85;
const cubic = (t: number): number => t * t * t;
const easeOutCubic = Easing.out(cubic);
const easeInCubic = Easing.in(cubic);

/**
 * Entrance and exit progress for this entry at a frame: 0→1 over `enter` from its first frame, 1→0
 * over `exit` into its last. Both are stamped by the planner only where the PiP really appears or
 * disappears; an entry the PiP carries into (a layout change under it) has neither and holds at 1.
 */
function pipPhaseAt(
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
  const enterT =
    enterFrames > 0
      ? interpolate(frame, [0, enterFrames], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: easeOutCubic,
        })
      : 1;
  const exitT =
    exitFrames > 0
      ? interpolate(frame, [durationInFrames - exitFrames, durationInFrames], [1, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
          easing: easeInCubic,
        })
      : 1;
  return { t: Math.min(enterT, exitT), opacity: enterT * exitT };
}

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
  const { fps, width: outW, height: outH, durationInFrames } = useVideoConfig();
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
  const phaseAt = (f: number): number => pipPhaseAt(f, enter, exit, fps, durationInFrames).t;
  const { t, opacity } = pipPhaseAt(frame, enter, exit, fps, durationInFrames);

  // pos=region:<id>: the PiP fills a hole the deck's slide leaves for it, at that hole's size, corners
  // and opacity this frame; it moves and fades with the slide (src/regions/regions.ts)
  const box = regionId(pos) !== undefined ? regionAt(props, frame, fps) : null;
  // The theme's PiP framing (pipZoom, the seam punch) is for a PiP-sized camera. In a slide's hole it scales with
  // the hole's width: all of it at the corner PiP's 21%, none at full frame, in between while the hole morphs (so a
  // camera growing from the corner to the whole frame eases out of the punch-in instead of jumping).
  const zoomFor = (b: { w: number } | null): number =>
    b ? 1 + (pipZoom - 1) * Math.max(0, Math.min(1, (1 - b.w) / (1 - PIP_FRAC))) : pipZoom;
  const zoom = zoomFor(box);
  const pipW = box ? Math.round(box.w * outW) : Math.round(outW * PIP_FRAC);
  const pipH = box
    ? Math.round(box.h * outH)
    : shape === "wide"
      ? Math.round(outH * PIP_FRAC) // percentage of height (original behavior)
      : pipW; // square: same as width in pixels
  const borderRadius = shape === "circle" ? "50%" : shape === "square" ? "12%" : "6.3%";

  const objectPosition = fb
    ? `${((fb.x + fb.width / 2) * 100).toFixed(1)}% ${((fb.y + fb.height / 2) * 100).toFixed(1)}%`
    : "center 20%";

  // One entry's entrance and exit share a type (the planner stamps both from the same pip-anim)
  const type = t < 1 ? (enter?.type ?? exit?.type) : undefined;
  const atTop = pos.startsWith("t");
  const atRight = pos.endsWith("r");
  const motion: React.CSSProperties = {};
  // How far the PiP moves this frame, for the motion blur: its free corner under a scale, its whole
  // box under a slide. Blurred only while it moves; a still PiP gets no filter.
  let velocity: Velocity = STILL;
  if (type === "scale") {
    motion.opacity = opacity;
    motion.transform = `scale(${SCALE_FROM + (1 - SCALE_FROM) * t})`;
    motion.transformOrigin = box ? "center" : `${atRight ? "right" : "left"} ${atTop ? "top" : "bottom"}`;
    const grow = (1 - SCALE_FROM) * velocityAt(phaseAt, frame);
    velocity = { dx: grow * pipW, dy: grow * pipH };
  } else if (type === "fade") {
    motion.opacity = opacity;
  } else if (type === "slide") {
    // in from (and out to) its own side edge, just past the frame
    const offscreen = pipW * 1.35;
    motion.transform = `translateX(${(atRight ? 1 : -1) * offscreen * (1 - t)}px)`;
    velocity = { dx: offscreen * velocityAt(phaseAt, frame), dy: 0 };
  }
  // A corner change: glide from the old corner (props.moveFrom) over MOVE_S, eased.
  const moveFrom = props.moveFrom as string | undefined;
  // (a region's box moves with its slide instead)
  if (moveFrom && moveFrom !== pos && !box) {
    const corner = (p: string) => ({
      x: p.includes("r") ? outW * (1 - 0.0485) - pipW : outW * 0.0485,
      y: p.includes("t") ? outH * 0.0245 : outH * (1 - 0.0435) - pipH,
    });
    const from = corner(moveFrom);
    const to = corner(pos);
    const moveFrames = Math.round(MOVE_S * fps);
    const k = 1 - Easing.inOut((x) => Easing.cubic(x))(Math.min(1, frame / moveFrames));
    if (k > 0) {
      const glide = `translate(${(from.x - to.x) * k}px, ${(from.y - to.y) * k}px)`;
      motion.transform = motion.transform ? `${glide} ${motion.transform}` : glide;
      const dk = 1 / moveFrames;
      velocity = { dx: (to.x - from.x) * dk * 1.5, dy: (to.y - from.y) * dk * 1.5 };
    }
  }
  // A hole moving or reshaping (a slide's transition, a click): blur by how fast its edges move this frame
  if (box) {
    const prev = regionAt(props, frame - 1, fps) ?? box;
    const next = regionAt(props, frame + 1, fps) ?? box;
    const edge = (a0: number, s0: number, a1: number, s1: number) =>
      (Math.abs(a1 - a0) + Math.abs(a1 + s1 - (a0 + s0))) / 2 / 2; // the faster-moving edge's mean, per frame
    const rx = edge(prev.x, prev.w, next.x, next.w) * outW;
    const ry = edge(prev.y, prev.h, next.y, next.h) * outH;
    if (rx || ry) velocity = { dx: Math.max(Math.abs(velocity.dx), rx), dy: Math.max(Math.abs(velocity.dy), ry) };
  }
  const blur = useMotionBlur(velocity, (t < 1 ? (enter?.blur ?? exit?.blur) : undefined) !== false);
  // ...and keep the face's framing smooth while it does: fit the face to where the move set out from and to where
  // it comes to rest, and go between the two as the box's size does. Fitting afresh every frame, the fit's clamp
  // to the picture's edge switches on and off partway, and the face lurches against the moving box.
  const move = box && pipZoom !== 1 && fb && box.fit !== "frame" ? regionMoveAt(props, frame, fps) : null;
  if (regionId(pos) !== undefined && !box) return null;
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
        boxShadow: "0 4px 24px rgba(0,0,0,0.5)",
        border: "3px solid rgba(255,255,255,0.15)",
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
                ? movingCrop(pipW, pipH, zoomFor(move.from), zoomFor(move.to), fb, move, outW, outH)
                : zoomedCrop(pipW, pipH, zoom, fb)),
          // the slide's blur; scaled up a little so the blurred edge doesn't show what's behind
          ...(box?.b || verbZoom !== 1
            ? {
                ...(box?.b ? { filter: `blur(${box.b * outW}px)` } : {}),
                scale: String(verbZoom * (box?.b ? 1 + (4 * box.b * outW) / Math.min(pipW, pipH) : 1)),
                // push in on the face, as the full-frame camera does
                transformOrigin: fb && box?.fit !== "frame" ? objectPosition : "center 40%",
              }
            : {}),
        }}
      />
    </div>
  );
};

/** How long a PiP takes to glide to a new corner. */
const MOVE_S = 0.45;

/** The host's camera is 16:9; face bounds are fractions of it. */
const SOURCE_ASPECT = 16 / 9;
/** Where the face's centre sits in a zoomed PiP, down from the top: a little high, for headroom. */
const FACE_Y = 0.5;

/** Cover-fit `zoom`x, placed so the face sits centred (and a little high), clamped to the frame. */
function zoomedCrop(
  w: number,
  h: number,
  zoom: number,
  fb: { x: number; y: number; width: number; height: number },
): React.CSSProperties {
  const cover = Math.max(w / SOURCE_ASPECT, h); // rendered height at zoom 1
  const vh = cover * zoom;
  const vw = vh * SOURCE_ASPECT;
  const fx = (fb.x + fb.width / 2) * vw;
  const fy = (fb.y + fb.height / 2) * vh;
  const left = Math.min(0, Math.max(w - vw, w / 2 - fx));
  const top = Math.min(0, Math.max(h - vh, h * FACE_Y - fy));
  return { position: "absolute", left, top, width: vw, height: vh, maxWidth: "none" };
}

/** The face's framing partway through a region's move: between its fit at the move's two ends, as far along as
 * the box's size is (so the picture always covers the box: both ends do, and the box is between them). */
function movingCrop(
  w: number,
  h: number,
  zoom0: number,
  zoom1: number,
  fb: { x: number; y: number; width: number; height: number },
  move: { from: { w: number; h: number }; to: { w: number; h: number } },
  outW: number,
  outH: number,
): React.CSSProperties {
  const w0 = move.from.w * outW,
    h0 = move.from.h * outH;
  const w1 = move.to.w * outW,
    h1 = move.to.h * outH;
  const dw = w1 - w0,
    dh = h1 - h0;
  if (Math.abs(dw) < 0.5 && Math.abs(dh) < 0.5) return zoomedCrop(w, h, zoom1, fb);
  const p = Math.max(0, Math.min(1, Math.abs(dw) >= Math.abs(dh) ? (w - w0) / dw : (h - h0) / dh));
  const a = zoomedCrop(w0, h0, zoom0, fb) as Record<string, number>;
  const b = zoomedCrop(w1, h1, zoom1, fb) as Record<string, number>;
  const mix = (k: string) => a[k] + (b[k] - a[k]) * p;
  return {
    position: "absolute",
    left: mix("left"),
    top: mix("top"),
    width: mix("width"),
    height: mix("height"),
    maxWidth: "none",
  };
}
