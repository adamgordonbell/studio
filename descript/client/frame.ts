// client/frame.ts — what the two lanes' frames share.
//
// A frame is everything one paint of a lane needs and everything a pointer on it can mean, worked
// out before anything is drawn. fold-frame.ts and source-frame.ts compute one from plain values,
// fold-paint.ts and source-paint.ts draw it, and a press asks the last frame what is under it. So
// what can be clicked is what is on screen, and none of it needs a page to test.
//
// All positions in a frame are canvas px (paint.ts DPR per CSS px).

/** Width of `text` in `font`: the one thing a frame needs from a canvas. */
export type Measure = (font: string, text: string) => number;

/** The round ✕ that removes a clip, or brings a silenced band back. */
export interface Cross { x: number; y: number }

/** Radius drawn, and the slack a press gets around it. */
export const CROSS_R = 11;
const CROSS_SLOP = 4;

export const onCross = (c: Cross, x: number, y: number): boolean =>
  (x - c.x) ** 2 + (y - c.y) ** 2 <= (CROSS_R + CROSS_SLOP) ** 2;

export function paintCross(ctx: CanvasRenderingContext2D, { x, y }: Cross): void {
  const d = 4.5;
  ctx.fillStyle = "rgba(20,24,31,0.92)"; ctx.beginPath(); ctx.arc(x, y, CROSS_R, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "#ff9628"; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.strokeStyle = "#ffb24e"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x - d, y - d); ctx.lineTo(x + d, y + d); ctx.moveTo(x + d, y - d); ctx.lineTo(x - d, y + d); ctx.stroke();
}
