<script setup lang="ts">
// Two people and a layout: the base layouts for an interview or a two-host show. Each person is a Region (Studio
// fills it with that person's camera, cropped to the face), and changing `layout` moves both boxes there on a
// spring-like ease, so the layout changes are motion, not cuts. Drive it from the slide's named steps:
//
//   ---
//   name: quines
//   steps: [dna, mutation, feature, hardened]
//   ---
//   <Stage a="host" b="guest" a-name="Host" b-name="Guest"
//          :layouts="{ dna: 'two', mutation: 'b-big', feature: 'card', hardened: 'a-points' }">
//     <template #points> … what the panel shows (points, a diagram, a quote) … </template>
//   </Stage>
//
// With no `layout`, the layout is the current step's entry in `layouts`, or the step name itself when it names a
// layout; a step that's neither keeps the layout before it.
//
// Layouts (a = left person, b = right person):
//   two          side by side, equal
//   a | b        one person full frame, the other slides out
//   a-big        a full frame, b in a circle bottom right (b-big: the reverse)
//   a-points     a on the left, the panel on the right (b-points: b on the left)
//   card         both in small circles at the bottom corners, the panel big in the middle
// The panel and the name tags are drawn over the video (<Over>), so they can sit across a region.
import { computed } from "vue";
import { useSlideContext } from "@slidev/client";
import { useStep } from "../composables/step";
import Over from "./Over.vue";
import Region from "./Region.vue";

const props = withDefaults(
  defineProps<{
    layout?: string; layouts?: Record<string, string>
    a?: string; b?: string; aName?: string; bName?: string; tags?: boolean
  }>(),
  { a: "a", b: "b", aName: "", bName: "", tags: true },
)
const { steps } = useStep()
const { $clicks } = useSlideContext()

type Box = { x: number; y: number; w: number; h: number; r: number; o: number }
const W = 980
const H = 551
const G = 16
const half = (W - 3 * G) / 2
const full: Box = { x: 0, y: 0, w: W, h: H, r: 0, o: 1 }
const left: Box = { x: G, y: G, w: half, h: H - 2 * G, r: 22, o: 1 }
const right: Box = { x: 2 * G + half, y: G, w: half, h: H - 2 * G, r: 22, o: 1 }
const offL: Box = { ...left, x: -half - G, o: 0 }
const offR: Box = { ...right, x: W + G, o: 0 }
const circle = (x: number): Box => ({ x, y: H - 210 - 24, w: 210, h: 210, r: 105, o: 1 })
const side: Box = { x: G, y: G, w: 400, h: H - 2 * G, r: 22, o: 1 }
const small = (x: number): Box => ({ x, y: H - 150 - 22, w: 150, h: 150, r: 75, o: 1 })

// [a, b, panel] per layout
const LAYOUTS: Record<string, [Box, Box, Box | null]> = {
  two: [left, right, null],
  a: [full, offR, null],
  b: [offL, full, null],
  "a-big": [full, circle(W - 210 - 26), null],
  "b-big": [circle(W - 210 - 26), full, null],
  "a-points": [side, offR, { x: 400 + 2 * G, y: G, w: W - 400 - 3 * G, h: H - 2 * G, r: 22, o: 1 }],
  "b-points": [offL, side, { x: 400 + 2 * G, y: G, w: W - 400 - 3 * G, h: H - 2 * G, r: 22, o: 1 }],
  card: [small(26), small(W - 150 - 26), { x: 110, y: 40, w: W - 220, h: H - 230, r: 22, o: 1 }],
}

// the layout: the prop, else the latest step up to now that names one (through `layouts` or by its own name)
const current = computed(() => {
  if (props.layout) return props.layout
  for (let k = Math.min($clicks.value, steps.value.length - 1); k >= 0; k--) {
    const name = steps.value[k]
    const l = props.layouts?.[name] ?? name
    if (l in LAYOUTS) return l
  }
  return "two"
})
const boxes = computed(() => LAYOUTS[current.value] ?? LAYOUTS.two)
const css = (b: Box) => ({
  left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px`, borderRadius: `${b.r}px`, opacity: b.o,
})
// the name tag sits at the bottom left of a box big enough to carry one
const tag = (b: Box) => (b.o > 0 && b.w >= 300 ? { left: `${b.x + 18}px`, top: `${b.y + b.h - 56}px`, opacity: 1 } : { left: `${b.x + 18}px`, top: `${b.y + b.h - 56}px`, opacity: 0 })
</script>

<template>
  <div class="studio-stage">
    <Region :id="a" class="person" :style="css(boxes[0])" />
    <Region :id="b" class="person" :style="css(boxes[1])" />
    <Over>
      <div v-if="tags && aName" class="tag" :style="tag(boxes[0])">{{ aName }}</div>
      <div v-if="tags && bName" class="tag" :style="tag(boxes[1])">{{ bName }}</div>
      <div class="panel" :class="{ on: !!boxes[2] }" :style="boxes[2] ? css(boxes[2]) : {}">
        <slot name="points" />
      </div>
    </Over>
  </div>
</template>

<style scoped>
.studio-stage { position: absolute; inset: 0; width: 980px; height: 551px; }
.person { position: absolute; transition: all .75s cubic-bezier(.34, 1.25, .64, 1); }
.tag { position: absolute; padding: .3rem .8rem; border-radius: 10px; background: rgba(20, 16, 34, .78);
  color: var(--studio-fg, #fff); font: 600 1rem "Inter", sans-serif; letter-spacing: -.01em;
  border: 1px solid rgba(195, 189, 255, .25); transition: all .75s cubic-bezier(.34, 1.25, .64, 1); }
.panel { position: absolute; opacity: 0; transform: translateY(18px) scale(.97); padding: 1.6rem 1.8rem;
  background: var(--studio-panel, rgba(35, 31, 51, .94)); border: 1px solid rgba(195, 189, 255, .22);
  transition: all .6s cubic-bezier(.34, 1.4, .64, 1); overflow: hidden; }
.panel.on { opacity: 1; transform: none; }
</style>
