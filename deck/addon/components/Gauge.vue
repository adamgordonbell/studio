<script setup lang="ts">
// The engine's speedometer gauge (GaugeRun's SpeedometerGauge), as a slide component that's driven by steps:
// it pops in on a spring, then the needle springs to `value` (0..1 of the sweep) every time `value` changes.
import { computed, toRef } from 'vue'
import { useEnter, useSpring, SPRING } from '../composables/spring'

const props = withDefaults(defineProps<{ value: number; size?: number; label?: string }>(), { size: 260 })
const enter = useEnter(SPRING.gauge)
const needle = useSpring(toRef(props, 'value'), SPRING.needle, 150).value
const angle = computed(() => -130 + needle.value * 280)
const c = computed(() => props.size / 2)
const tip = computed(() => {
  const a = (angle.value * Math.PI) / 180, l = props.size * 0.38
  return { x: c.value + l * Math.cos(a), y: c.value + l * Math.sin(a) }
})
</script>

<template>
  <div class="gauge" :style="{ width: size + 'px', transform: `scale(${0.3 + 0.7 * enter})`, opacity: Math.min(1, enter) }">
    <svg :width="size" :height="size" :viewBox="`0 0 ${size} ${size}`">
      <circle :cx="c" :cy="c" :r="size * .46" fill="none" stroke="rgba(255,255,255,.85)" stroke-width="5" />
      <circle :cx="c" :cy="c" :r="size * .4" fill="none" class="band2" :stroke-width="size * .08" opacity=".7" />
      <circle :cx="c" :cy="c" :r="size * .3" fill="none" class="band1" :stroke-width="size * .1" opacity=".8" />
      <circle :cx="c" :cy="c" :r="size * .22" class="fill1" />
      <circle :cx="c" :cy="c" :r="size * .14" class="core" />
      <line :x1="c" :y1="c" :x2="tip.x" :y2="tip.y" stroke="white" stroke-width="3" stroke-linecap="round" />
      <circle :cx="c" :cy="c" r="4" fill="white" />
    </svg>
    <div v-if="label" class="label">{{ label }}</div>
  </div>
</template>

<style scoped>
.gauge { display: inline-flex; flex-direction: column; align-items: center; transform-origin: center; }
.band2 { stroke: var(--studio-secondary, #a697fc); }
.band1 { stroke: var(--studio-accent, #c3bdff); }
.fill1 { fill: var(--studio-accent, #c3bdff); }
.core { fill: var(--studio-primary, #492e8e); }
.label { margin-top: 10px; font-weight: 700; font-size: 1.1rem; color: rgba(255,255,255,.8); }
</style>
