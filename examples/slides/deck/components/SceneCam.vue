<script setup lang="ts">
// SceneCam: a camera inside the slide. Two modes:
//
//  1. Push and drift (no `shots`): the whole slide pushes in slowly from the moment it is on screen and drifts, so
//     a slide with nothing to point at never holds still.
//       <SceneCam :push="[1.09, -2, -2.5]" :over="6"> … </SceneCam>
//
//  2. Shots (`shots`): mark elements with a focus name, `data-focus="db"` (HTML or SVG, anywhere inside), and say
//     which name the camera looks at from each click (a click number, or a step name from the slide's `steps:`).
//     Per click it eases to frame that element (scaled to `fill` of the frame, clamped so the slide's edges never
//     show), and a slow drift keeps going under it, so a held shot never freezes. `null` (or no key yet) is the
//     wide shot. `a+b` frames two elements together; `db@0.6` frames one at another fill.
//       <SceneCam :shots="{ 1: 'phone', 2: 'db', 3: 'phone+db', 5: null }"> … <div data-focus="db">…</div> … </SceneCam>
//
// Boxes are measured from the page, in the stage's own coordinates (each element's rect against the drift layer's
// rect, so a transform caught mid-way cancels out), after each click has rendered: a build that adds or moves an
// element is framed where it lands. The first shot on a slide is set without easing. All the timing is CSS
// transitions and animations, so it runs on Studio's virtual capture clock.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useSlideContext } from '@slidev/client'
import { useStep } from 'slidev-addon-studio/composables/step'

type Push = [number, number?, number?]
const props = withDefaults(defineProps<{
  shots?: Record<string | number, string | null>
  fill?: number       // share of the frame the focused box fills (the tighter of width and height)
  max?: number        // never push in further than this
  ease?: number       // seconds to move between shots
  drift?: number      // the drift's extra push while holding (0 = none)
  driftOver?: number  // seconds for one drift swing (it goes back and forth)
  push?: Push         // push-and-drift mode: [scale, x%, y%] reached at the end of `over`
  over?: number       // push-and-drift mode: seconds
  origin?: string     // push-and-drift mode: the point it pushes towards
  view?: [number, number] // shots mode: the band of the frame (top, bottom, 0-1) a shot frames into, e.g. above the captions
}>(), { view: () => [0, 1], fill: 0.82, max: 2.6, ease: 1.1, drift: 0.035, driftOver: 9, push: () => [1.09, -1.8, -2.2], over: 6, origin: '45% 40%' })

const { $clicks, $page, $nav } = useSlideContext()
const { steps } = useStep()
const active = computed(() => $nav.value.currentPage === $page.value)
const shotMode = computed(() => !!props.shots && Object.keys(props.shots).length > 0)

/** the focus spec at the current click: the last key at or before it */
const spec = computed<string | null>(() => {
  if (!props.shots) return null
  let best: string | null = null, bestAt = -1
  for (const [k, v] of Object.entries(props.shots)) {
    const at = /^\d+$/.test(k) ? Number(k) : steps.value.indexOf(k)
    if (at >= 0 && at <= $clicks.value && at >= bestAt) { best = v; bestAt = at }
  }
  return best
})

const stage = ref<HTMLElement>()
const layer = ref<HTMLElement>()
const cam = ref('translate(0px, 0px) scale(1)')
const instant = ref(true)

function frame(s: string | null): string | undefined {
  const st = stage.value, ly = layer.value
  if (!st || !ly) return undefined
  const W = st.clientWidth, H = st.clientHeight
  if (!s) return 'translate(0px, 0px) scale(1)'
  const [names, fillStr] = s.split('@')
  const fill = fillStr ? Number(fillStr) : props.fill
  const L = ly.getBoundingClientRect()
  if (!W || !H || !L.width || !L.height) return undefined
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const n of names.split('+')) {
    for (const el of ly.querySelectorAll(`[data-focus="${n.trim()}"]`)) {
      const r = (el as Element).getBoundingClientRect()
      if (!r.width && !r.height) continue
      x0 = Math.min(x0, ((r.left - L.left) / L.width) * W); x1 = Math.max(x1, ((r.right - L.left) / L.width) * W)
      y0 = Math.min(y0, ((r.top - L.top) / L.height) * H); y1 = Math.max(y1, ((r.bottom - L.top) / L.height) * H)
    }
  }
  if (!isFinite(x0)) return undefined
  const bw = x1 - x0, bh = y1 - y0
  const [v0, v1] = props.view, Hv = H * (v1 - v0), cy = H * (v0 + v1) / 2
  const k = Math.max(1, Math.min(props.max, Math.min(W / bw, Hv / bh) * fill))
  let tx = W / 2 - k * (x0 + bw / 2), ty = cy - k * (y0 + bh / 2)
  // the slide's edges stay outside the band
  tx = Math.min(0, Math.max(W - k * W, tx)); ty = Math.min(H * v0, Math.max(H * v1 - k * H, ty))
  return `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${k.toFixed(3)})`
}

let placed = false
async function aim() {
  if (!shotMode.value) return
  await nextTick()
  const t = frame(spec.value)
  if (t === undefined) return
  instant.value = !placed
  cam.value = t
  placed = true
}
onMounted(aim)
watch([spec, $clicks], aim)
watch(active, (on) => { if (on) aim() })
</script>

<template>
  <div ref="stage" class="sc">
    <div class="sc-cam" :class="{ push: !shotMode && active }"
      :style="shotMode
        ? { transform: cam, transition: instant ? 'none' : `transform ${ease}s cubic-bezier(.45, 0, .2, 1)` }
        : { '--sc-s': push[0], '--sc-x': (push[1] ?? 0) + '%', '--sc-y': (push[2] ?? 0) + '%', animationDuration: over + 's', transformOrigin: origin }">
      <div ref="layer" class="sc-drift" :class="{ on: shotMode && drift > 0 && active }"
        :style="{ '--sc-d': 1 + drift, animationDuration: driftOver + 's' }">
        <slot />
      </div>
    </div>
  </div>
</template>

<style scoped>
.sc { position: absolute; inset: 0; overflow: hidden; }
.sc-cam { position: absolute; inset: 0; transform-origin: 0 0; will-change: transform; }
.sc-cam.push { animation-name: sc-push; animation-timing-function: cubic-bezier(.25, .1, .4, 1); animation-fill-mode: forwards; }
@keyframes sc-push { from { transform: scale(1) translate(0, 0); } to { transform: scale(var(--sc-s)) translate(var(--sc-x), var(--sc-y)); } }
.sc-drift { position: absolute; inset: 0; transform-origin: 50% 45%; }
.sc-drift.on { animation-name: sc-drift; animation-timing-function: ease-in-out; animation-iteration-count: infinite; animation-direction: alternate; }
@keyframes sc-drift { from { transform: scale(1) translate(0, 0); } to { transform: scale(var(--sc-d)) translate(-0.6%, -0.8%); } }
</style>
