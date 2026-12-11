import React from "react";
import { AbsoluteFill, Easing, useCurrentFrame, useVideoConfig, interpolate } from "remotion";
import { useTheme } from "../ThemeContext";
import { msToFrame } from "../utils";

/** Iris transition: circular ring closes in then opens out. */
const IrisTransition: React.FC<{
  durationInFrames: number;
  color1: string;
  color2: string;
}> = ({ durationInFrames, color1, color2 }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const mid = durationInFrames / 2;
  const maxRadius = Math.sqrt(width * width + height * height) / 2;

  // Close in during first half, open out during second half
  const radius = interpolate(frame, [0, mid, durationInFrames], [maxRadius, 0, maxRadius], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const cx = width / 2;
  const cy = height / 2;

  return (
    <AbsoluteFill>
      <svg width={width} height={height} style={{ position: "absolute", top: 0, left: 0 }}>
        <defs>
          <radialGradient id="iris-grad" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={color1} />
            <stop offset="100%" stopColor={color2} />
          </radialGradient>
          <mask id="iris-mask">
            <rect width={width} height={height} fill="white" />
            <circle cx={cx} cy={cy} r={radius} fill="black" />
          </mask>
        </defs>
        <rect width={width} height={height} fill="url(#iris-grad)" mask="url(#iris-mask)" />
      </svg>
    </AbsoluteFill>
  );
};

/** Gradient transition: horizontal color wash slides across frame. */
const GradientTransition: React.FC<{
  durationInFrames: number;
  colors: string[];
}> = ({ durationInFrames, colors }) => {
  const frame = useCurrentFrame();
  const { width } = useVideoConfig();

  // Slide from right to left across the frame, then off-screen
  const offset = interpolate(frame, [0, durationInFrames], [width, -width], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const gradient = `linear-gradient(90deg, ${colors.join(", ")})`;

  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          top: 0,
          left: offset,
          width: width * 2,
          height: "100%",
          background: gradient,
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * Dip: fades to a colour (black by default) and back, darkest at the midpoint. Centre it on a jump
 * cut the footage has no handles for (a crossfade would need frames past the cut on both sides).
 */
const DipTransition: React.FC<{ durationInFrames: number; color: string }> = ({ durationInFrames, color }) => {
  const frame = useCurrentFrame();
  const mid = durationInFrames / 2;
  const opacity = interpolate(frame, [0, mid, durationInFrames], [0, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut((t: number) => t * t),
  });
  return <AbsoluteFill style={{ backgroundColor: color, opacity }} />;
};

/** Transition overlay: brief visual break between sections. */
export const Transition: React.FC<{
  type: "iris" | "gradient" | "dip";
  durationMs: number;
  colors?: string;
}> = ({ type, durationMs, colors: colorsStr }) => {
  const { fps } = useVideoConfig();
  const theme = useTheme();
  const durationInFrames = msToFrame(durationMs, fps);

  if (type === "dip") {
    return <DipTransition durationInFrames={durationInFrames} color={colorsStr?.split(",")[0] ?? "#000"} />;
  }

  if (type === "iris") {
    const color1 = colorsStr?.split(",")[0] ?? theme.primary;
    const color2 = colorsStr?.split(",")[1] ?? theme.accent;
    return <IrisTransition durationInFrames={durationInFrames} color1={color1} color2={color2} />;
  }

  // gradient
  const defaultColors = ["#ec4899", "#06b6d4", "#ffffff"];
  const gradientColors = colorsStr ? colorsStr.split(",") : defaultColors;
  return <GradientTransition durationInFrames={durationInFrames} colors={gradientColors} />;
};
