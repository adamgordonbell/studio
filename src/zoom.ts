import type { CameraEase, DepthMove, ZoomSegment } from "./types/timeline";

/** Push-in progress: eases in over the first fifth, then constant speed to the end, so a push
 *  that ends on a camera change is still moving when it pops instead of settling first. */
export function pushEase(t: number, easeIn = 0.2): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const total = 1 - easeIn / 2;
  return t < easeIn ? (t * t) / (2 * easeIn) / total : (t - easeIn / 2) / total;
}

/** A push's progress at `t` (0..1 of its span) under `ease` (CameraDirective.ease): in is `pushEase`, out a cubic that
 *  starts fast and settles (a punch), inout a smoothstep (a pullout, a way out). */
export function easeBy(ease: CameraEase | undefined, t: number): number {
  const u = Math.min(1, Math.max(0, t));
  if (ease === "linear") return u;
  if (ease === "out") return 1 - Math.pow(1 - u, 3);
  if (ease === "inout") return u * u * (3 - 2 * u);
  return pushEase(u);
}

/** The seam punch at `ms`: every Descript seam toggles the host framing between 1 and 1 + amount,
 *  so a jump in the head reads as a cut to a second camera. */
export function seamPunchAt(ms: number, seams: number[] | undefined, amount: number | undefined): number {
  if (!seams || !amount) return 1;
  let n = 0;
  for (const s of seams) if (s <= ms + 1) n++;
  return n % 2 === 1 ? 1 + amount : 1;
}

/** The camera's zoom at a time, in its parts: the slow zoom (breathing or a push), the punch-ins, and the slow
 *  zoom's depth when it has one (docs/parallax.md). */
export interface ZoomParts {
  /** the slow zoom's scale (breathing or a push) */
  breath: number;
  /** the punch-ins' (jump, jump-hold) */
  jump: number;
  /** the slow zoom's depth, with how far through its move (0..1: the push's progress, the breath's depth) and ms
   *  since its camera window began */
  depth?: { move: DepthMove; progress: number; sinceMs: number };
  /** a named move's framing, from its segment (it outlasts the move's camera window) */
  origin?: string;
  aim?: true;
}

export function zoomPartsAt(timeMs: number, zoomTrack: ZoomSegment[]): ZoomParts {
  let breathScale = 1;
  let jumpScale = 1;
  let depth: ZoomParts["depth"];
  let framing: Pick<ZoomParts, "origin" | "aim"> = {};
  for (const seg of zoomTrack) {
    if (timeMs < seg.startMs || timeMs > seg.endMs) continue;
    if (seg.type === "breathe" && (seg.origin || seg.aim))
      framing = { ...(seg.origin ? { origin: seg.origin } : {}), ...(seg.aim ? { aim: seg.aim } : {}) };
    if (seg.type === "breathe" && seg.push) {
      const span = seg.push.endMs - seg.push.startMs;
      const t = span > 0 ? Math.min(Math.max((timeMs - seg.push.startMs) / span, 0), 1) : 1;
      const e = easeBy(seg.push.ease, t);
      // from the scale it starts on (1, or where the move before it ended) to 1 + amount
      const from = seg.push.from ?? 1;
      breathScale = from + (1 + seg.amount - from) * e;
      if (seg.depth)
        depth = { move: seg.depth, progress: e, sinceMs: timeMs - (seg.windowStartMs ?? seg.push.startMs) };
    } else if (seg.type === "breathe") {
      const elapsed = timeMs - seg.startMs + seg.initialPhase * seg.periodMs;
      const wave = (1 - Math.cos((2 * Math.PI * elapsed) / seg.periodMs)) / 2;
      breathScale = 1 + seg.amount * wave;
      if (seg.depth) depth = { move: seg.depth, progress: wave, sinceMs: timeMs - (seg.windowStartMs ?? seg.startMs) };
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
  return { breath: breathScale, jump: jumpScale, ...(depth ? { depth } : {}), ...framing };
}

/** Compute composite camera scale at a given time from the unified zoom track.
 *  Breathing and jump scales are multiplied together (matching the old behavior). */
export function scaleAt(timeMs: number, zoomTrack: ZoomSegment[]): number {
  const p = zoomPartsAt(timeMs, zoomTrack);
  return p.breath * p.jump;
}
