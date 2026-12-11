<script setup lang="ts">
// The engine's title-card (TitleCardOverlay + DecorativeRings), as a slide component: big text fitted to 85% of the
// width (capped at 12% of the height) on the panel colour, three bold rings behind it, sliding up on a spring.
import { ref, computed } from 'vue'
import { useEnter, SPRING } from '../composables/spring'
import { useFitText } from '../composables/fit'

const props = withDefaults(defineProps<{ text: string; rings?: boolean }>(), { rings: true })
const W = 980, H = 551
const el = ref<HTMLElement>()
// one line within 85% of the width (fitText's job in the engine), less the text's 30px side padding
const size = useFitText(el, () => props.text, { width: W * 0.85 - 60, max: H * 0.12 })
const p = useEnter(SPRING.tokenReveal)
const style = computed(() => ({ opacity: Math.min(1, p.value * 1.4), transform: `translateY(${(1 - p.value) * 40}px)` }))
const ringSizes = [{ r: 320, w: 50 }, { r: 230, w: 40 }, { r: 150, w: 30 }].map(x => ({ r: x.r * W / 1920, w: x.w * W / 1920 }))
</script>

<template>
  <div class="title-card" :class="{ plain: !rings }" :style="style">
    <svg v-if="rings" class="rings" :viewBox="`0 0 ${W} ${H}`">
      <circle v-for="(r, i) in ringSizes" :key="i" :cx="W * 0.18" :cy="H * 0.45" :r="r.r" fill="none" :stroke-width="r.w" />
    </svg>
    <div ref="el" class="t" :style="{ fontSize: size + 'px' }">{{ text }}</div>
    <div v-if="!rings" class="bar" />
  </div>
</template>

<style scoped>
.title-card { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  background: var(--studio-panel, rgba(35, 31, 51, .94)); }
.title-card.plain { background: var(--studio-bg, #231f33); }
.rings { position: absolute; inset: 0; width: 100%; height: 100%; opacity: .25; stroke: var(--studio-secondary, #a697fc); }
.t { position: relative; font-weight: 900; color: white; white-space: nowrap; line-height: 1.2; padding: 0 30px; }
.plain .t { font-weight: 700; color: var(--studio-fg, #fafafa); }
.bar { margin-top: 22px; width: 137px; height: 6px; border-radius: 3px;
  background: linear-gradient(to right, var(--studio-accent, #c3bdff) 50%, var(--studio-secondary, #a697fc) 50%); }
</style>
