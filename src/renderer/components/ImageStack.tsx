import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig, spring } from "remotion";
import { useTheme } from "../ThemeContext";
import { msToFrame, useTransition } from "../utils";

/** Seeded PRNG (mulberry32) for deterministic renders. */
function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPRING_CONFIG = { damping: 12, stiffness: 180, mass: 0.7 };

interface CardLayout {
  rotation: number; // degrees
  offsetX: number; // px from center
  offsetY: number; // px from center
}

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
  const cards = React.useMemo<CardLayout[]>(() => {
    const rand = mulberry32(7);
    return images.map((_img, i) => ({
      rotation: (rand() - 0.5) * 16, // ±8 degrees
      offsetX: (rand() - 0.5) * 120 + (i % 2 === 0 ? -40 : 40), // alternate left/right
      offsetY: (rand() - 0.5) * 80 + i * 20, // cascade downward
    }));
  }, [images]);

  // Evenly space reveals across the duration
  const totalFrames = msToFrame(durationMs, fps);
  const revealInterval = images.length > 1 ? totalFrames / images.length : 0;

  // Card dimensions — fit landscape thumbnails within the viewport
  // Use 16:9 aspect ratio for cards, sized to ~78% of the narrower dimension
  const cardW = Math.min(width * 0.78, height * 0.78 * (16 / 9));
  const cardH = cardW * (9 / 16);

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        ...(bg === "blur"
          ? { background: "rgba(0, 0, 0, 0.3)", backdropFilter: "blur(10px)" }
          : bg === "none"
            ? { background: "transparent" }
            : { background: theme.panelBg.replace(/[\d.]+\)$/, "1)") }),
        ...containerStyle,
      }}
    >
      {images.map((src, i) => {
        const revealFrame = Math.round(i * revealInterval);
        const elapsed = frame - revealFrame;
        if (elapsed < 0) return null;

        const entrance = spring({
          frame: elapsed,
          fps,
          config: SPRING_CONFIG,
          durationInFrames: 15,
        });

        const card = cards[i];
        const scale = 0.85 + entrance * 0.15; // 0.85 → 1.0
        const rotate = card.rotation;
        const x = card.offsetX;
        const y = card.offsetY + (1 - entrance) * 80; // slide up 80px

        return (
          <div
            key={i}
            style={{
              position: "absolute",
              width: cardW,
              height: cardH,
              transform: `translate(${x}px, ${y}px) rotate(${rotate}deg) scale(${scale})`,
              opacity: entrance,
              zIndex: i,
              borderRadius: 16,
              overflow: "hidden",
              boxShadow: `0 12px 50px rgba(0, 0, 0, ${0.4 + i * 0.08})`,
              border: "3px solid rgba(255, 255, 255, 0.1)",
              background: "#111",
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
