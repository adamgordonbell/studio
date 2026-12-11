import React from "react";
import { Img, staticFile, useCurrentFrame, useVideoConfig, interpolate } from "remotion";
import type { Position } from "../../types/timeline";
import { SPRING, msToFrame, useTransition } from "../utils";
import type { TransitionAnimation } from "../utils";

/** Animated image overlay with entrance animations and Ken Burns zoom.
 *  Supports slide-down, slide-up, and fade entrance animations.
 *  Zoom > 1 produces a slow Ken Burns push-in over the image duration. */
export const AnimatedImage: React.FC<{
  src: string;
  containerStyle: React.CSSProperties;
  isFullOrPip: boolean;
  pos: Position;
  anim?: "slide-down" | "slide-up" | "fade";
  zoom?: number;
  durationMs: number;
}> = ({ src, containerStyle, isFullOrPip: _isFullOrPip, pos, anim, zoom, durationMs }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const durationInFrames = msToFrame(durationMs, fps);

  // Map action.anim to TransitionAnimation type
  const enterAnim: TransitionAnimation =
    anim === "slide-down" ? "slide-down" : anim === "slide-up" ? "slide-up" : anim === "fade" ? "fade" : "none";

  const { style: transitionStyle } = useTransition(durationMs, {
    enterSpring: SPRING.imageSlide,
    enterFrames: 20,
    enter: enterAnim,
    exit: "fade",
    slidePercent: 100,
  });

  let zoomTransform = "";
  if (zoom && zoom > 1) {
    const progress = Math.min(frame / durationInFrames, 1);
    const zoomScale = interpolate(progress, [0, 1], [1.0, zoom], { extrapolateRight: "clamp" });
    zoomTransform = `scale(${zoomScale})`;
  }

  // Merge zoom transform with transition style transform
  const combinedTransform = [transitionStyle.transform, zoomTransform].filter(Boolean).join(" ") || undefined;

  const animStyle: React.CSSProperties = {
    ...containerStyle,
    ...(pos === "full" && { background: "#000" }),
    ...transitionStyle,
    transform: combinedTransform,
    transformOrigin: "center center",
  };

  const isFull = pos === "full";
  const isContain = pos === "contain";
  const isPip = pos.startsWith("pip-");
  const imgStyle: React.CSSProperties = {
    ...(isFull || isContain
      ? { width: "100%", height: "100%", objectFit: "contain" as const }
      : isPip
        ? { width: "100%", height: "100%", objectFit: "cover" as const }
        : { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" as const }),
    borderRadius: isFull || isContain ? 0 : isPip ? 0 : 12,
    // drop-shadow follows the alpha, so a PNG with transparent padding (a small card placed off
    // the host's face) doesn't show a faint rectangle where box-shadow would outline the whole box.
    filter: isFull || isContain || isPip ? undefined : "drop-shadow(0 8px 32px rgba(0,0,0,0.5))",
  };

  return (
    <div style={animStyle}>
      <Img src={staticFile(src)} style={imgStyle} />
    </div>
  );
};
