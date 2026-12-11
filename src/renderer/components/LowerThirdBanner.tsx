import React from "react";
import { Img, staticFile } from "remotion";
import { useTheme } from "../ThemeContext";
import { useTransition } from "../utils";

/** Generic lower-third text banner with optional logo.
 *  Slides up from bottom, holds, slides down at end. */
export const LowerThirdBanner: React.FC<{
  text: string;
  durationMs: number;
  logo?: string;
  pos?: "top";
}> = ({ text, durationMs, logo, pos }) => {
  const top = pos === "top";
  const theme = useTheme();

  const { style } = useTransition(durationMs, {
    enter: top ? "slide-down" : "slide-up",
    exit: top ? "slide-up" : "slide-down",
    slidePercent: 100,
  });

  return (
    <div
      style={{
        position: "absolute",
        ...(top ? { top: 0 } : { bottom: 0 }),
        left: 0,
        width: "100%",
        pointerEvents: "none",
        ...style,
      }}
    >
      <div
        style={{
          backgroundColor: `${theme.primary}CC`,
          color: "white",
          fontSize: 48,
          fontFamily: "Montserrat, sans-serif",
          fontWeight: 700,
          padding: "28px 48px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 24,
        }}
      >
        {logo && <Img src={staticFile(logo)} style={{ width: 56, height: 56, objectFit: "contain" }} />}
        {text}
      </div>
    </div>
  );
};
