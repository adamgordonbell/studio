import type { ZoomSegment } from "./types/timeline";

/** Push-in progress: eases in over the first fifth, then constant speed to the end, so a push
 *  that ends on a camera change is still moving when it pops instead of settling first. */
export function pushEase(t: number, easeIn = 0.2): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const total = 1 - easeIn / 2;
  return t < easeIn ? (t * t) / (2 * easeIn) / total : (t - easeIn / 2) / total;
}

/** The seam punch at `ms`: every Descript seam toggles the host framing between 1 and 1 + amount,
 *  so a jump in the head reads as a cut to a second camera. */
export function seamPunchAt(ms: number, seams: number[] | undefined, amount: number | undefined): number {
  if (!seams || !amount) return 1;
  let n = 0;
  for (const s of seams) if (s <= ms + 1) n++;
  return n % 2 === 1 ? 1 + amount : 1;
}

/** Compute composite camera scale at a given time from the unified zoom track.
 *  Breathing and jump scales are multiplied together (matching the old behavior). */
export function scaleAt(timeMs: number, zoomTrack: ZoomSegment[]): number {
  let breathScale = 1;
  let jumpScale = 1;
  for (const seg of zoomTrack) {
    if (timeMs < seg.startMs || timeMs > seg.endMs) continue;
    if (seg.type === "breathe" && seg.push) {
      const t = Math.min(Math.max((timeMs - seg.push.startMs) / (seg.push.endMs - seg.push.startMs), 0), 1);
      breathScale = 1 + seg.amount * pushEase(t);
    } else if (seg.type === "breathe") {
      const elapsed = timeMs - seg.startMs + seg.initialPhase * seg.periodMs;
      breathScale = 1 + (seg.amount * (1 - Math.cos((2 * Math.PI * elapsed) / seg.periodMs))) / 2;
    } else {
      let s: number;
      if (!seg.holdEndMs || timeMs <= seg.holdEndMs) {
        s = 1 + seg.amount;
      } else {
        const t = (timeMs - seg.holdEndMs) / (seg.endMs - seg.holdEndMs);
        s = 1 + (seg.amount * (1 + Math.cos(Math.PI * t))) / 2;
      }
      jumpScale = Math.max(jumpScale, s);
    }
  }
  return breathScale * jumpScale;
}
