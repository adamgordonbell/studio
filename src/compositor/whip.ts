// Whip and zoom switch transitions (docs/transitions.md § Whip and zoom): pure arithmetic on a SwitchPhase, used
// by the draw-list evaluator (src/compositor/evaluate.ts) and ContinuousVideo's approximation in Remotion.
//
// Both smear the cut instead of moving one shot across the other. Over the window the outgoing shot speeds up
// (a whip slides a little way in its direction, a zoom grows about the face) until the cut, where the incoming shot
// takes over already moving and settles. Every frame of the window is a sub-frame accumulation: the video layer is
// drawn at `samples` instants across the shutter and the copies are averaged (renderer/src/smear.rs), so a whip
// streaks along its direction and a zoom streaks out from the face. A brief lift toward white peaks early in the
// window. The numbers come from NetworkChuck's whips, measured frame by frame (docs/transitions.md).

import type { SwitchPhase } from "../renderer/switch-runs";
import type { SwitchDir } from "../types/timeline";
import type { SmearEffect } from "./types";

export const WHIP = {
  /** how far each shot is drawn off its place at the cut, of the frame along the direction */
  shift: 0.12,
  /** the longest smear (at the cut), of the frame along the direction: the reference streaks run 20-25% */
  smear: 0.24,
  /** the default lift toward white at its peak (the reference lifts a dark frame about 0.5) */
  flash: 0.3,
};

export const ZOOM = {
  /** the outgoing shot grows to 1 + this at the cut; the incoming one starts at 1 + `inScale` and settles */
  outScale: 0.45,
  inScale: 0.3,
  /** the longest radial smear: copies grow by up to this much about the centre */
  smear: 0.2,
  flash: 0.15,
  /** a zoom to or from a shot with no face (a slide, a screen): big letters smeared radially show as stripes, so
   *  the smear is this much lighter and runs only over the middle `textSpan` of the window, about the cut */
  textSmear: 0.08,
  textSpan: 0.5,
};

/** The window's shape: where the crossfade at the cut runs (of the window) and where the lift peaks. Kept to an
 *  eighth of the window: wider, the outgoing face showed as a ghost over a dark incoming slide. */
const FADE_FROM = 0.4375;
const FADE_TO = 0.5625;
const FLASH_PEAK = 0.19;
/** Output px between two sub-frame copies. A linear smear is then blurred along its line by half that (smear.rs),
 *  so 12 px joins; a radial one is not, so its copies sit closer (at the corner furthest from the centre). */
const PX_PER_SAMPLE = { linear: 12, radial: 5 };
const MIN_SAMPLES = 3;
const MAX_SAMPLES = { linear: 32, radial: 48 };

export function isSmearType(type: string | undefined): type is "whip" | "zoom" {
  return type === "whip" || type === "zoom";
}

/** 0→1 across the window, at the frame's centre: the first frame of an 8-frame window is 1/16, the last 15/16. */
export function smearProgress(phase: SwitchPhase, absoluteFrame: number): number {
  const from = phase.cutFrame - phase.halfFrames;
  return Math.min(1, Math.max(0, (absoluteFrame - from + 0.5) / (2 * phase.halfFrames)));
}

/** The smear's strength over the window, 0..1: already strong on the first frame, strongest at the cut. */
export function smearBell(p: number): number {
  return Math.sin(Math.PI * Math.min(1, Math.max(0, p))) ** 0.6;
}

/** The smear's strength for this phase at p: the bell, nothing with blur=off, and for a zoom with a faceless
 *  side (`text`) a shorter bell about the cut. */
export function smearStrength(phase: SwitchPhase, p: number): number {
  if (phase.blur === false) return 0;
  if (phase.type !== "zoom" || !phase.text) return smearBell(p);
  const half = ZOOM.textSpan / 2;
  return Math.abs(p - 0.5) >= half ? 0 : smearBell((p - 0.5 + half) / ZOOM.textSpan);
}

/** The lift toward white over the window, 0..1 of the peak: up in two frames, then down to nothing by the end
 *  (the reference's luma, normalised: 0.56, 1, 0.71, 0.59, 0.47, 0.32, 0.17, 0.02). */
export function flashShape(p: number): number {
  if (p <= 0 || p >= 1) return 0;
  if (p < FLASH_PEAK) return Math.sqrt(p / FLASH_PEAK);
  return ((1 - p) / (1 - FLASH_PEAK)) ** 1.3;
}

/** The incoming shot's opacity: a short crossfade across the cut (smoothstep), so the cut lands mid-smear. */
export function incomingOpacity(p: number): number {
  const t = Math.min(1, Math.max(0, (p - FADE_FROM) / (FADE_TO - FADE_FROM)));
  return t * t * (3 - 2 * t);
}

/** A unit vector along a whip's direction (the way the picture moves). */
export function dirVector(dir: SwitchDir | undefined): { x: number; y: number } {
  switch (dir) {
    case "right":
      return { x: 1, y: 0 };
    case "up":
      return { x: 0, y: -1 };
    case "down":
      return { x: 0, y: 1 };
    case "left":
    default:
      return { x: -1, y: 0 };
  }
}

/** One shot's place during a whip or zoom: an offset (fractions of the frame), a scale about the zoom's centre, and
 *  its opacity. The outgoing shot leaves in the direction and the incoming one arrives from behind it. */
export interface SmearPlace {
  dx: number;
  dy: number;
  scale: number;
  opacity: number;
}

export function smearPlace(phase: SwitchPhase, absoluteFrame: number, role: "outgoing" | "incoming"): SmearPlace {
  const p = smearProgress(phase, absoluteFrame);
  const v = dirVector(phase.dir);
  if (role === "outgoing") {
    const q = Math.min(1, p / 0.5) ** 2; // ease in to the cut
    if (phase.type === "zoom") return { dx: 0, dy: 0, scale: 1 + ZOOM.outScale * q, opacity: 1 };
    return { dx: v.x * WHIP.shift * q, dy: v.y * WHIP.shift * q, scale: 1, opacity: 1 };
  }
  const r = Math.max(0, 1 - Math.max(0, p - 0.5) / 0.5) ** 2; // 1 at the cut, easing out to 0
  const opacity = incomingOpacity(p);
  if (phase.type === "zoom") return { dx: 0, dy: 0, scale: 1 + ZOOM.inScale * r, opacity };
  return { dx: -v.x * WHIP.shift * r, dy: -v.y * WHIP.shift * r, scale: 1, opacity };
}

/**
 * The sub-frame accumulation for the video layer at this frame of a whip or zoom (the SmearEffect every op of the
 * layer carries, so the renderer draws them as one layer and smears that). `centre`: the zoom's centre, layout px.
 * `renderScale`: output px per layout px, which sets how many copies keep the streaks continuous. Null when the
 * frame is outside the window or blur is off and there is no flash.
 */
export function smearEffect(
  phase: SwitchPhase,
  absoluteFrame: number,
  o: { width: number; height: number; renderScale: number; group: string; centre?: { x: number; y: number } },
): SmearEffect | null {
  if (absoluteFrame < phase.cutFrame - phase.halfFrames || absoluteFrame >= phase.cutFrame + phase.halfFrames)
    return null;
  const p = smearProgress(phase, absoluteFrame);
  const bell = smearStrength(phase, p);
  const peak = phase.flash ?? (phase.type === "zoom" ? ZOOM.flash : WHIP.flash);
  const lift = r3(peak * flashShape(p));
  if (bell <= 0 && lift <= 0) return null;
  const samplesFor = (px: number, kind: "linear" | "radial") =>
    Math.max(MIN_SAMPLES, Math.min(MAX_SAMPLES[kind], Math.ceil((px * o.renderScale) / PX_PER_SAMPLE[kind])));
  if (phase.type === "zoom") {
    const c = o.centre ?? { x: o.width / 2, y: o.height / 2 };
    const amount = (phase.text ? ZOOM.textSmear : ZOOM.smear) * bell;
    // the longest streak is at the frame's corner furthest from the centre
    const reach = Math.hypot(Math.max(c.x, o.width - c.x), Math.max(c.y, o.height - c.y));
    return {
      type: "smear",
      group: o.group,
      kind: "radial",
      samples: bell > 0 ? samplesFor(reach * amount, "radial") : 1,
      cx: r3(c.x),
      cy: r3(c.y),
      amount: r6(amount),
      ...(lift > 0 ? { lift } : {}),
    };
  }
  const v = dirVector(phase.dir);
  const len = WHIP.smear * bell * (v.x !== 0 ? o.width : o.height);
  return {
    type: "smear",
    group: o.group,
    kind: "linear",
    samples: bell > 0 ? samplesFor(len, "linear") : 1,
    dx: r3(v.x * len),
    dy: r3(v.y * len),
    ...(lift > 0 ? { lift } : {}),
  };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
