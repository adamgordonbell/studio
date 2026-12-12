import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { useTheme } from "../ThemeContext";
import { useTransition } from "../utils";
// The cards' places, timing and entrance are pure and live in src/compositor/stack-geometry.ts (shared with the
// draw-list evaluator).
import {
  STACK_CARD,
  stackBackground,
  stackCardAt,
  stackCards,
  stackCardSize,
  type CardLayout,
} from "../../compositor/stack-geometry";

export const ImageStack: React.FC<{
  images: string[];
  durationMs: number;
  bg?: string;
}> = ({ images, durationMs, bg }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const theme = useTheme();

  const { style: containerStyle } = useTransition(durationMs, {
    enter: "fade",
    exit: "fade",
    exitFrames: 10,
    minFrames: 0,
  });

  // Generate deterministic layout per card — spread out so they don't fully cover each other
  const cards = React.useMemo<CardLayout[]>(() => stackCards(images.length), [images]);

  // Card dimensions — fit landscape thumbnails within the viewport
  const { cardW, cardH } = stackCardSize(width, height);
  const background = stackBackground(bg, theme.panelBg);

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        ...(bg === "blur"
          ? { background: background ?? undefined, backdropFilter: "blur(10px)" }
          : { background: background ?? "transparent" }),
        ...containerStyle,
      }}
    >
      {images.map((src, i) => {
        const at = stackCardAt(i, cards[i], images.length, frame, durationMs, fps);
        if (!at) return null;

        return (
          <div
            key={i}
            style={{
              position: "absolute",
              width: cardW,
              height: cardH,
              transform: `translate(${at.x}px, ${at.y}px) rotate(${at.rotate}deg) scale(${at.scale})`,
              opacity: at.entrance,
              zIndex: i,
              borderRadius: STACK_CARD.radius,
              overflow: "hidden",
              boxShadow: `0 ${STACK_CARD.shadowDy}px ${STACK_CARD.shadowBlur}px rgba(0, 0, 0, ${at.shadowAlpha})`,
              border: `${STACK_CARD.border}px solid ${STACK_CARD.borderColor}`,
              background: STACK_CARD.background,
            }}
          >
            <Img
              src={staticFile(src)}
              style={{
                width: "100%",
                height: "100%",
                objectFit: "contain",
              }}
            />
          </div>
        );
      })}
    </AbsoluteFill>
  );
};
