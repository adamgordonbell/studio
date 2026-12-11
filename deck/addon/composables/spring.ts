// Studio's springs (src/planner/policy.ts SPRING), as Vue: a value that springs to its target whenever the
// target changes. Time is performance.now(), which Studio's deck renderer drives frame by frame, so the
// motion renders identically to Remotion's spring(); once settled the rAF loop stops and the page goes idle.
import { ref, watch, onMounted, type Ref } from 'vue'

export interface SpringConfig { damping: number; stiffness: number; mass: number }
export const SPRING = {
  panel: { damping: 20, stiffness: 80, mass: 0.8 },
  tokenReveal: { damping: 14, stiffness: 150, mass: 0.8 },
  pop: { damping: 10, stiffness: 200, mass: 0.5 },
  gauge: { damping: 18, stiffness: 100, mass: 0.8 },
  needle: { damping: 12, stiffness: 40, mass: 1.2 },
  card: { damping: 16, stiffness: 120, mass: 0.7 },
} as const

/** 0 → 1 progress of a damped spring at t seconds (analytic, like Remotion's). */
export function springAt(t: number, { damping: c, stiffness: k, mass: m }: SpringConfig): number {
  const w0 = Math.sqrt(k / m), z = c / (2 * Math.sqrt(k * m))
  if (z < 1) {
    const wd = w0 * Math.sqrt(1 - z * z)
    return 1 - Math.exp(-z * w0 * t) * (Math.cos(wd * t) + ((z * w0) / wd) * Math.sin(wd * t))
  }
  if (z === 1) return 1 - Math.exp(-w0 * t) * (1 + w0 * t)
  const s = Math.sqrt(z * z - 1), r1 = -w0 * (z - s), r2 = -w0 * (z + s)
  return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1)
}

/** A number that springs to target.value whenever it changes (from where it is). `delayMs` holds before moving. */
export function useSpring(target: Ref<number>, config: SpringConfig, delayMs = 0) {
  const value = ref(target.value)
  let raf = 0
  const go = (to: number) => {
    cancelAnimationFrame(raf)
    const from = value.value, t0 = performance.now() + delayMs
    const tick = () => {
      const t = (performance.now() - t0) / 1000
      if (t < 0) { raf = requestAnimationFrame(tick); return }
      const p = springAt(t, config)
      value.value = from + (to - from) * p
      // settled: stop, so the page goes idle and the renderer holds the frame
      if (t > 0.3 && Math.abs(1 - p) < 1e-3) { value.value = to; return }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
  }
  watch(target, go)
  return { value, go }
}

/** Springs 0 → 1 once, when the component mounts. */
export function useEnter(config: SpringConfig, delayMs = 0) {
  const t = ref(0)
  const s = useSpring(t, config, delayMs)
  onMounted(() => { s.value.value = 0; t.value = 1 })
  return s.value
}
