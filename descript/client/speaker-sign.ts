// client/speaker-sign.ts — the loudspeaker that says whether music is heard: waves while it is, a cross while it is not.
//
// In: whether it is. Out: the lines of it, on a square of SIGN px, for a button (svg) or a canvas. The two differ in shape,
// not in colour.

export const SIGN = 16;
const BODY = "M1.5 6h3l4-3.5v11L4.5 10h-3z", WAVES = "M10.6 5.4a3.6 3.6 0 0 1 0 5.2M12.6 3.4a6.4 6.4 0 0 1 0 9.2", CROSS = "M10.8 5.8l4.4 4.4M15.2 5.8l-4.4 4.4";

export const speakerSvg = (on: boolean): string =>
  `<svg width="${SIGN}" height="${SIGN}" viewBox="0 0 ${SIGN} ${SIGN}" aria-hidden="true" style="vertical-align:-3px"><path d="${BODY}" fill="currentColor"/><path d="${on ? WAVES : CROSS}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

export function drawSpeaker(ctx: CanvasRenderingContext2D, x: number, y: number, on: boolean, ink: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = ctx.strokeStyle = ink; ctx.lineWidth = 1.6; ctx.lineCap = "round";
  ctx.fill(new Path2D(BODY));
  ctx.stroke(new Path2D(on ? WAVES : CROSS));
  ctx.restore();
}
