import React from "react";
import { AbsoluteFill, useVideoConfig } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { fontFamily } from "../font";
import { useTheme } from "../ThemeContext";
import { SPRING, useTransition } from "../utils";
import { DecorativeRings } from "./DecorativeRings";

const MAX_WIDTH_RATIO = 0.85;

export const TitleCardOverlay: React.FC<{ text: string; durationMs: number; rings?: boolean; fadeMs?: number }> = ({
  text,
  durationMs,
  rings = true,
  fadeMs,
}) => {
  const { width, height, fps } = useVideoConfig();
  const theme = useTheme();

  const fitted = fitText({
    fontFamily,
    text,
    withinWidth: width * MAX_WIDTH_RATIO,
  });

  const maxFont = height * 0.12;
  const fontSize = Math.min(fitted.fontSize, maxFont);

  // fadeMs: a slow linear-ish dip into the card (an ending) instead of the snappy slide-up, and it
  // holds to its last frame rather than fading back out to the video.
  const { style } = useTransition(
    durationMs,
    fadeMs
      ? {
          enterSpring: { damping: 200, stiffness: 20, mass: 1 },
          enterFrames: Math.round((fadeMs / 1000) * fps),
          enter: "fade",
          exit: "none",
        }
      : { enterSpring: SPRING.tokenReveal, enter: "slide-up", exit: "fade", slideDistance: 40 },
  );

  return (
    <AbsoluteFill
      style={{
        // rings: translucent panel over the video. plain: the theme's slide background, opaque.
        background: rings ? theme.panelBg : theme.bg,
        backdropFilter: rings ? "blur(10px)" : undefined,
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
        ...style,
      }}
    >
      {rings && <DecorativeRings width={width} height={height} color={theme.secondary} variant="bold" />}
      <div
        style={{
          fontFamily,
          fontWeight: rings ? 900 : 700,
          fontSize,
          color: rings ? "white" : theme.fg,
          textAlign: "center",
          lineHeight: 1.2,
          padding: "0 60px",
        }}
      >
        {text}
      </div>
      {!rings && (
        <div
          style={{
            marginTop: Math.round(height * 0.04),
            width: Math.round(width * 0.14),
            height: 6,
            borderRadius: 3,
            background: `linear-gradient(to right, ${theme.accent} 50%, ${theme.secondary} 50%)`,
          }}
        />
      )}
    </AbsoluteFill>
  );
};
