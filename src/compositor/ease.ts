// The easings the renderer's geometry uses, without Remotion: the same numbers as its `interpolate` with both
// ends clamped and `Easing.in/out/inOut(cubic)` (tests/compositor-geometry.test.ts holds them to it).

export const cubic = (t: number): number => t * t * t;
export const easeInCubic = cubic;
export const easeOutCubic = (t: number): number => 1 - cubic(1 - t);
export const easeInOutCubic = (t: number): number => (t < 0.5 ? cubic(t * 2) / 2 : 1 - cubic((1 - t) * 2) / 2);

/** `x` mapped from [x0, x1] to [y0, y1], clamped at both ends, eased in between. */
export function ramp(
  x: number,
  [x0, x1]: [number, number],
  [y0, y1]: [number, number],
  easing: (t: number) => number = (t) => t,
): number {
  const c = Math.min(Math.max(x, x0), x1);
  if (x0 === x1) return y0;
  return y0 + easing((c - x0) / (x1 - x0)) * (y1 - y0);
}
