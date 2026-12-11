import React from "react";
import { interpolate } from "remotion";
import { useTheme } from "../ThemeContext";
import { useMotionBlur } from "../motion-blur";

interface PanelOverlayProps {
  side: "left" | "right";
  width: number;
  panelProgress: number;
  /** change in panelProgress this frame (usePanelVelocity): motion-blurs the slide while it moves */
  panelVelocity?: number;
  top?: number;
  padding?: number;
  borderRadius?: number;
  children: React.ReactNode;
}

export const PanelOverlay: React.FC<PanelOverlayProps> = ({
  side,
  width,
  panelProgress,
  panelVelocity = 0,
  top = 200,
  padding = 28,
  borderRadius = 20,
  children,
}) => {
  const theme = useTheme();

  const slideX = side === "right" ? 60 : -60;
  const edgeOffset = 40;
  const blur = useMotionBlur({ dx: panelVelocity * slideX, dy: 0 });

  return (
    <div
      style={{
        position: "absolute",
        ...(side === "right" ? { right: edgeOffset } : { left: edgeOffset }),
        top,
        width,
        background: theme.panelBg,
        backdropFilter: "blur(20px)",
        borderRadius,
        padding,
        opacity: interpolate(panelProgress, [0, 1], [0, 1]),
        transform: `translateX(${interpolate(panelProgress, [0, 1], [slideX, 0])}px)`,
        boxShadow: "0 8px 40px rgba(0, 0, 0, 0.5)",
        ...blur.style,
      }}
    >
      {blur.defs}
      {children}
    </div>
  );
};
