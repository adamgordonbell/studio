import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig, interpolate, Easing } from "remotion";

export const ScrollCapture: React.FC<{
  screenshot: string;
  imageHeight: number;
  durationSec: number;
  width: number;
  height: number;
  scrollStart: number;
  scrollEnd: number;
}> = ({ screenshot, imageHeight, scrollStart, scrollEnd }) => {
  const frame = useCurrentFrame();
  const { durationInFrames, height } = useVideoConfig();

  const maxScroll = Math.max(0, imageHeight - height);
  const startY = scrollStart * maxScroll;
  const endY = scrollEnd * maxScroll;

  const translateY = interpolate(frame, [0, durationInFrames - 1], [-startY, -endY], {
    easing: Easing.inOut((t) => Easing.cubic(t)),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill style={{ backgroundColor: "white" }}>
      <Img
        src={staticFile(screenshot)}
        style={{
          position: "absolute",
          width: "100%",
          transform: `translateY(${translateY}px)`,
        }}
      />
    </AbsoluteFill>
  );
};
