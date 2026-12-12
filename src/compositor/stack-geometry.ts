// The image stack's numbers at a frame (the `stack` component): a pile of 16:9 cards dealt one after another, each
// a little turned and offset, popping in on a spring. Lifted out of src/renderer/components/ImageStack.tsx, which
// lays them out as CSS; the draw-list evaluator turns them into fills and pictures.

import { msToFrame } from "./frames";
import { spring } from "./spring";
import { transitionAt } from "./transition";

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

/** The card's CSS: its corner radius, border, fill and shadow. */
export const STACK_CARD = {
  radius: 16,
  border: 3,
  borderColor: "rgba(255, 255, 255, 0.1)",
  background: "#111",
  shadowDy: 12,
  shadowBlur: 50,
} as const;

export interface CardLayout {
  /** degrees */
  rotation: number;
  /** px from the frame's centre */
  offsetX: number;
  offsetY: number;
}

/** Where each of `count` cards rests: spread out so they don't fully cover each other. */
export function stackCards(count: number): CardLayout[] {
  const rand = mulberry32(7);
  return Array.from({ length: count }, (_x, i) => ({
    rotation: (rand() - 0.5) * 16, // ±8 degrees
    offsetX: (rand() - 0.5) * 120 + (i % 2 === 0 ? -40 : 40), // alternate left/right
    offsetY: (rand() - 0.5) * 80 + i * 20, // cascade downward
  }));
}

/** Card size: 16:9, about 78% of the frame's narrower dimension. */
export function stackCardSize(width: number, height: number): { cardW: number; cardH: number } {
  const cardW = Math.min(width * 0.78, height * 0.78 * (16 / 9));
  return { cardW, cardH: cardW * (9 / 16) };
}

/** The frame card `i` of `count` is dealt on: evenly spaced across the duration. */
export function stackRevealFrame(i: number, count: number, durationMs: number, fps: number): number {
  const totalFrames = msToFrame(durationMs, fps);
  const revealInterval = count > 1 ? totalFrames / count : 0;
  return Math.round(i * revealInterval);
}

export interface CardAt {
  /** the card's transform about its own centre: translate(x, y) rotate(rotate deg) scale(scale) */
  x: number;
  y: number;
  rotate: number;
  scale: number;
  /** the entrance spring (it overshoots 1; as an opacity CSS clamps it) */
  entrance: number;
  /** the alpha of the card's black shadow */
  shadowAlpha: number;
}

/** Card `i` at `frame` of the stack, or null before it is dealt. */
export function stackCardAt(
  i: number,
  card: CardLayout,
  count: number,
  frame: number,
  durationMs: number,
  fps: number,
): CardAt | null {
  const elapsed = frame - stackRevealFrame(i, count, durationMs, fps);
  if (elapsed < 0) return null;
  const entrance = spring({ frame: elapsed, fps, config: SPRING_CONFIG, durationInFrames: 15 });
  return {
    x: card.offsetX,
    y: card.offsetY + (1 - entrance) * 80, // slide up 80px
    rotate: card.rotation,
    scale: 0.85 + entrance * 0.15, // 0.85 → 1.0
    entrance,
    shadowAlpha: 0.4 + i * 0.08,
  };
}

/** The whole stack's opacity: fades in on a spring, out over its last 10 frames. */
export function stackOpacity(frame: number, durationMs: number, fps: number): number {
  const { enter, exit } = transitionAt(frame, fps, durationMs, { exitFrames: 10, minFrames: 0 });
  return enter * exit;
}

/** The stack's backdrop: the theme's panel colour made opaque, a dim, or nothing. */
export function stackBackground(bg: string | undefined, panelBg: string): string | null {
  if (bg === "blur") return "rgba(0, 0, 0, 0.3)";
  if (bg === "none") return null;
  return panelBg.replace(/[\d.]+\)$/, "1)");
}
