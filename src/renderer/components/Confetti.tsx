import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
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

const COLORS = [
  "#FF6B6B", // red
  "#FFD93D", // yellow
  "#6BCB77", // green
  "#4D96FF", // blue
  "#FF6BFF", // pink
  "#FF9F43", // orange
  "#54E5FF", // cyan
  "#C084FC", // purple
];

interface Particle {
  x: number; // initial x position (0-1 fraction of width)
  color: string;
  size: number; // px
  rotation: number; // initial rotation degrees
  spinSpeed: number; // degrees per frame
  driftX: number; // horizontal drift per frame (fraction of width)
  fallSpeed: number; // vertical speed (fraction of height per frame)
  delay: number; // delay in frames before appearing
  shape: "rect" | "circle";
}

/** Confetti burst overlay — deterministic particle animation.
 *  Particles spawn at top and fall with gravity, drift, spin, and fade. */
export const Confetti: React.FC<{
  durationMs: number;
  intensity?: number;
}> = ({ durationMs, intensity = 1 }) => {
  const frame = useCurrentFrame();
  const { width, height, fps } = useVideoConfig();
  const durationInFrames = msToFrame(durationMs, fps);
  const theme = useTheme();

  const exitFrames = Math.round(durationInFrames * 0.3);
  const { style: containerStyle } = useTransition(durationMs, {
    enter: "none",
    exit: "fade",
    exitFrames,
    minFrames: 0,
  });

  const PARTICLE_COUNT = Math.round(80 * intensity);
  const SEED = 42;

  // Generate particles deterministically
  // Theme-aware colors: accent + secondary first, then festive palette
  const particles = React.useMemo<Particle[]>(() => {
    const colors = [theme.accent, theme.secondary, ...COLORS.slice(2)];
    const rand = mulberry32(SEED);
    const result: Particle[] = [];
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      result.push({
        x: rand(),
        color: colors[Math.floor(rand() * colors.length)],
        size: 12 + rand() * 20,
        rotation: rand() * 360,
        spinSpeed: (rand() - 0.5) * 12,
        driftX: (rand() - 0.5) * 0.003,
        fallSpeed: 0.008 + rand() * 0.012,
        delay: Math.floor(rand() * Math.min(durationInFrames * 0.3, 15)),
        shape: rand() > 0.5 ? "rect" : "circle",
      });
    }
    return result;
  }, [PARTICLE_COUNT, durationInFrames, theme.accent, theme.secondary]);

  return (
    <AbsoluteFill style={{ pointerEvents: "none", overflow: "hidden", ...containerStyle }}>
      {particles.map((p, i) => {
        const activeFrame = frame - p.delay;
        if (activeFrame < 0) return null;

        // Vertical position: start above frame, accelerate downward (simple gravity)
        const gravity = 0.0003;
        const yFrac = p.fallSpeed * activeFrame + gravity * activeFrame * activeFrame;
        const y = yFrac * height - p.size;

        // Off-screen: skip rendering
        if (y > height + p.size) return null;

        // Horizontal position: initial + drift
        const x = (p.x + p.driftX * activeFrame) * width;

        // Rotation
        const rot = p.rotation + p.spinSpeed * activeFrame;

        const borderRadius = p.shape === "circle" ? "50%" : "3px";
        const w = p.shape === "rect" ? p.size * 0.5 : p.size;
        const h = p.shape === "rect" ? p.size : p.size;

        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: x,
              top: y,
              width: w,
              height: h,
              backgroundColor: p.color,
              borderRadius,
              transform: `rotate(${rot}deg)`,
              willChange: "transform",
            }}
          />
        );
      })}
    </AbsoluteFill>
  );
};
