// Remotion's spring() without Remotion: the same numbers (tests/compositor-geometry.test.ts holds it to the
// library's), so the draw-list evaluator and the React components animate from one function.
//
// It is a damped oscillator stepped one output frame at a time from rest at 0 toward 1 (each step is the closed
// form over that frame, from the state the step before left). `durationInFrames` stretches the spring's natural
// length (the frame from which it stays within 0.005 of 1) onto that many frames, and past them it is exactly 1.

export interface SpringConfig {
  damping?: number;
  mass?: number;
  stiffness?: number;
  overshootClamping?: boolean;
}

interface State {
  current: number;
  velocity: number;
  lastMs: number;
}

interface Resolved {
  damping: number;
  mass: number;
  stiffness: number;
}

function advance(s: State, nowMs: number, c: Resolved): State {
  const t = Math.min(nowMs - s.lastMs, 64) / 1000;
  const v0 = -s.velocity;
  const x0 = 1 - s.current;
  const zeta = c.damping / (2 * Math.sqrt(c.stiffness * c.mass));
  const omega0 = Math.sqrt(c.stiffness / c.mass);
  if (zeta < 1) {
    const omega1 = omega0 * Math.sqrt(1 - zeta ** 2);
    const sin1 = Math.sin(omega1 * t);
    const cos1 = Math.cos(omega1 * t);
    const envelope = Math.exp(-zeta * omega0 * t);
    const frag = envelope * (sin1 * ((v0 + zeta * omega0 * x0) / omega1) + x0 * cos1);
    return {
      current: 1 - frag,
      velocity: zeta * omega0 * frag - envelope * (cos1 * (v0 + zeta * omega0 * x0) - omega1 * x0 * sin1),
      lastMs: nowMs,
    };
  }
  // critically damped (Remotion uses this form for an overdamped spring too)
  const envelope = Math.exp(-omega0 * t);
  return {
    current: 1 - envelope * (x0 + (v0 + omega0 * x0) * t),
    velocity: envelope * (v0 * (t * omega0 - 1) + t * x0 * omega0 * omega0),
    lastMs: nowMs,
  };
}

function resolve(config: SpringConfig): Resolved {
  return { damping: config.damping ?? 10, mass: config.mass ?? 1, stiffness: config.stiffness ?? 100 };
}

/** The spring's position after `frame` frames (fractional: whole frames are stepped, then the rest). */
function positionAt(frame: number, fps: number, c: Resolved): number {
  const f = Math.max(0, frame);
  let s: State = { current: 0, velocity: 0, lastMs: 0 };
  for (let i = 0; i <= Math.floor(f); i++) s = advance(s, (i / fps) * 1000, c);
  if (f % 1 > 0) s = advance(s, (f / fps) * 1000, c);
  return s.current;
}

const measured = new Map<string, number>();

/** Remotion's measureSpring: the frame from which the spring stays within `threshold` of 1 for 20 frames. */
export function measureSpring(fps: number, config: SpringConfig = {}, threshold = 0.005): number {
  const c = resolve(config);
  const key = [fps, c.damping, c.mass, c.stiffness, threshold].join("-");
  const hit = measured.get(key);
  if (hit !== undefined) return hit;
  let s: State = { current: 0, velocity: 0, lastMs: 0 };
  let frame = 0;
  const step = (): number => {
    s = advance(s, (frame / fps) * 1000, c);
    return Math.abs(s.current - 1);
  };
  let difference = step();
  while (difference >= threshold) {
    frame++;
    difference = step();
  }
  let finished = frame;
  for (let i = 0; i < 20; i++) {
    frame++;
    difference = step();
    if (difference >= threshold) {
      i = 0;
      finished = frame + 1;
    }
  }
  measured.set(key, finished);
  return finished;
}

/** Remotion's spring({ frame, fps, config, durationInFrames }) from 0 to 1. */
export function spring(o: { frame: number; fps: number; config?: SpringConfig; durationInFrames?: number }): number {
  const config = o.config ?? {};
  const c = resolve(config);
  let frame = o.frame;
  if (o.durationInFrames !== undefined) {
    if (o.durationInFrames && frame > o.durationInFrames) return 1;
    frame = frame / (o.durationInFrames / measureSpring(o.fps, config));
  }
  const x = positionAt(frame, o.fps, c);
  return config.overshootClamping ? Math.min(x, 1) : x;
}
