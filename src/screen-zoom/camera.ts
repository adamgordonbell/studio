// The Screen-Studio-style camera for a captured screen clip: which part of the screen is in view at a
// moment of the clip. Pure and frame-addressed (Remotion renders frames in any order), ported from the
// kit's ScreenZoom scene (src/scenes/screen-zoom.tsx there), which was tuned by eye.

/** From plan.ts: at `t` s (clip clock) start moving to `scale` centred on (x, y), 0..1 of the screen, over `dur` s. */
export interface ZoomKeyframe {
  t: number;
  dur: number;
  scale: number;
  x: number;
  y: number;
}

/** The visible part of the screen: a square-scaled rect in 0..1 screen units (x0, y0, width w). */
export interface View {
  x0: number;
  y0: number;
  w: number;
}

export const WIDE: View = { x0: 0, y0: 0, w: 1 };

function toView(k: ZoomKeyframe): View {
  const w = 1 / Math.max(1, k.scale);
  const clamp = (c: number) => Math.min(1 - w, Math.max(0, c - w / 2));
  return { x0: clamp(k.x), y0: clamp(k.y), w };
}

/**
 * Between two views: the width moves on a log scale (a zoom feels even), and the rect zooms about the
 * fixed point of the two rects, so a zoom-in heads straight at its target. Equal widths = a plain pan.
 */
function lerpView(a: View, b: View, p: number): View {
  if (Math.abs(a.w - b.w) < 1e-3) return { x0: a.x0 + (b.x0 - a.x0) * p, y0: a.y0 + (b.y0 - a.y0) * p, w: a.w };
  const w = Math.exp(Math.log(a.w) + (Math.log(b.w) - Math.log(a.w)) * p);
  const q = (w - a.w) / (b.w - a.w);
  return { x0: a.x0 + (b.x0 - a.x0) * q, y0: a.y0 + (b.y0 - a.y0) * q, w };
}

/**
 * The move's progress curve, 0..1: a damped spring chasing a smootherstep target. A bare spring leaps
 * off the line and creeps; chasing an eased target gives a soft start, most of the travel mid-move, and
 * a spring's settle at the end.
 */
const curveCache = new Map<number, Float64Array>();
function springCurve(zeta: number): Float64Array {
  const hit = curveCache.get(zeta);
  if (hit) return hit;
  const N = 600;
  const ramp = 0.55;
  const simulate = (w: number) => {
    const out = new Float64Array(N + 1);
    let x = 0;
    let v = 0;
    const dt = 1 / N;
    for (let i = 0; i <= N; i++) {
      out[i] = x;
      const u = Math.min(1, (i * dt) / ramp);
      const g = u * u * u * (u * (6 * u - 15) + 10);
      for (let k = 0; k < 8; k++) {
        const a = w * w * (g - x) - 2 * zeta * w * v;
        v += a * (dt / 8);
        x += v * (dt / 8);
      }
    }
    return out;
  };
  let lo = 2;
  let hi = 80;
  for (let i = 0; i < 40; i++) {
    const w = (lo + hi) / 2;
    const c = simulate(w);
    if (Math.abs(c[N] - 1) > 0.01 || c.some((y) => y > 1.04)) lo = w;
    else hi = w;
  }
  const c = simulate(hi);
  const end = c[N];
  for (let i = 0; i <= N; i++) c[i] /= end;
  curveCache.set(zeta, c);
  return c;
}

function ease(curve: Float64Array, u: number): number {
  if (u >= 1) return 1;
  if (u <= 0) return 0;
  const N = curve.length - 1;
  const i = Math.floor(u * N);
  const f = u * N - i;
  return curve[i] + (curve[Math.min(N, i + 1)] - curve[i]) * f;
}

/**
 * The view at `sec` on the clip's clock. Each keyframe springs from wherever the camera was when it
 * started (mid-move included), so a keyframe can cut into a running move without a jump. Frames are
 * snapped to `fps` the way the kit's per-frame version did, so both render the same moves.
 */
export function viewAt(keyframes: ZoomKeyframe[], sec: number, fps = 30, damping = 1): View {
  const kfs = [...keyframes].sort((a, b) => a.t - b.t);
  const curve = springCurve(damping);
  const f = Math.round(sec * fps);
  let from = WIDE;
  for (let k = 0; k < kfs.length; k++) {
    const startF = Math.round(kfs[k].t * fps);
    if (startF > f) break;
    const nextF = k + 1 < kfs.length ? Math.round(kfs[k + 1].t * fps) : Infinity;
    const at = (frame: number) =>
      lerpView(from, toView(kfs[k]), ease(curve, (frame - startF) / Math.max(1, kfs[k].dur * fps)));
    if (nextF > f) return at(f);
    from = at(nextF - 1); // where the camera is on the frame before the next keyframe takes over
  }
  return from;
}

/** CSS transform for a full-size element showing `v`: transform-origin 0 0. */
export function viewTransform(v: View): string {
  return `scale(${(1 / v.w).toFixed(5)}) translate(${(-v.x0 * 100).toFixed(4)}%, ${(-v.y0 * 100).toFixed(4)}%)`;
}
