<script setup lang="ts">
// A section card (Studio's `list-section-intro`): the list comes in blurred, the active item sharpens, then
// takes the frame as the section's title while the rest leaves. It plays when the slide comes up, over `dur`
// seconds; show it for a sentence with `> [1]: shot deck slide=<name>`.
//
//   <SectionIntro title="Tabs vs Spaces" :items="['Round 1', 'Round 2', 'The Verdict']" :active="1" look="bars" />
//
// look: rings (bullets and rings, the default) or bars (countdown numbers, falling bars, a pill and a tick).
// Sizes and frame counts are the engine's (src/renderer/components/ListSectionIntro.tsx), so the two match.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
const props = withDefaults(defineProps<{ title: string; items: string[]; active?: number; look?: 'rings' | 'bars'; dur?: number }>(),
  { active: 0, look: 'rings', dur: 5 })
const bars = computed(() => props.look === 'bars')
const v = computed(() => (bars.value
  ? { size: 44, gap: 20, mb: 40, rowGap: 12, width: 0.75, titleFit: 0.6, titleMax: 90, heroFit: 0.7, heroMax: 0.11, shift: 0.12, leave: 40 }
  : { size: 48, gap: 24, mb: 50, rowGap: 14, width: 0.8, titleFit: 0.65, titleMax: 110, heroFit: 0.78, heroMax: 0.12, shift: 0.18, leave: 60 }))
const heroText = computed(() => (bars.value ? `${props.items.length - props.active}.  ` : '') + props.items[props.active])

// text widths at 100px in the regular weight, which is what the engine's fitText measures; the frame's aspect, for sizes that depend on both its sides
const root = ref<HTMLElement>()
const wTitle = ref(700), wHero = ref(1400), aspect = ref(604 / 1080)
let ro: ResizeObserver | undefined
onMounted(async () => {
  ro = new ResizeObserver(([e]) => { if (e.contentRect.height > 0) aspect.value = e.contentRect.width / e.contentRect.height })
  if (root.value) ro.observe(root.value)
  await document.fonts.load('400 100px Montserrat')
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.font = '400 100px Montserrat'
  wTitle.value = ctx.measureText(props.title).width
  wHero.value = ctx.measureText(heroText.value).width
})
onBeforeUnmount(() => ro?.disconnect())

// in the engine's pixels at 1080 high
const W = computed(() => 1080 * aspect.value)
const titleSize = computed(() => Math.min((v.value.titleFit * W.value * 100) / wTitle.value, v.value.titleMax))
const grow = computed(() => Math.min((v.value.heroFit * W.value * 100) / wHero.value, v.value.heroMax * 1080) / v.value.size)
const lift = computed(() => -props.active * (v.value.size * 1.2 + v.value.gap) - v.value.mb)

// the engine scales its 150-frame timeline to the card's length; springs keep their own frame counts
const k = computed(() => props.dur / 5)
const fr = (n: number) => `${n / 30}s`
const at = (n: number) => Math.round(n * k.value)
const vars = computed(() => ({
  '--size': v.value.size, '--gap': v.value.gap, '--mb': v.value.mb, '--row-gap': v.value.rowGap, '--width': v.value.width,
  '--title': titleSize.value, '--grow': grow.value, '--lift': lift.value, '--shift': v.value.shift * W.value, '--leave': v.value.leave,
  '--stagger': fr(at(5)), '--sharp': fr(at(40)), '--sharp-len': fr(at(15)), '--go': fr(at(70)), '--rings': fr(at(70) - 5),
  '--white': fr(at(70) + 5), '--dot-gone': fr(at(70) + 4), '--pill': fr(at(95)), '--tick': fr(at(105)), '--fall-out': fr(at(60) + 40),
}))
const COLORS = ['#facc15', '#ef4444', '#ffffff', '#8b5cf6', '#3b82f6', '#ec4899']
const fall = computed(() => Array.from({ length: 24 }, (_, i) => {
  const h = 60 + ((i * 31) % 120), speed = 0.6 + ((i * 17) % 40) / 40
  return { left: `${(i * 137.5) % 100}%`, background: COLORS[i % 6], '--w': 8 + (i % 3) * 4, '--h': h,
    animationDelay: fr(at(60) + 2 + (i % 8) * 2), animationDuration: fr((1080 + 50 + h + 40) / (18 * speed)) }
}))
</script>

<template>
  <Over><div ref="root" class="si" :class="{ 'si-bars': bars }" :style="vars">
    <svg v-if="!bars" class="si-arcs" viewBox="0 0 604 1080" preserveAspectRatio="xMinYMid slice">
      <circle cx="109" cy="486" r="320" stroke-width="50" /><circle cx="109" cy="486" r="230" stroke-width="40" />
      <circle cx="109" cy="486" r="150" stroke-width="30" />
    </svg>
    <div class="si-plexus" />
    <div v-if="bars" class="si-fall"><i v-for="(b, i) in fall" :key="i" :style="b" /></div>
    <div class="si-content">
      <div class="si-title">{{ title }}</div>
      <div class="si-rows">
        <div v-for="(text, i) in items" :key="i" class="si-row" :class="{ 'si-active': i === active }" :style="{ '--i': i }">
          <span v-if="bars" class="si-num si-grow">{{ items.length - i }}.</span><span v-else class="si-dot" />
          <span class="si-text si-grow">{{ text }}<template v-if="bars && i === active"><span class="si-pill" /><span class="si-tick">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="#22c55e" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </span></template></span>
        </div>
      </div>
    </div>
  </div></Over>
</template>

<style scoped>
@font-face { font-family: "Montserrat"; font-weight: 400; src: url("../fonts/Montserrat-Regular.ttf"); }
@font-face { font-family: "Montserrat"; font-weight: 700; src: url("../fonts/Montserrat-Bold.ttf"); }
@font-face { font-family: "Montserrat"; font-weight: 900; src: url("../fonts/Montserrat-Black.ttf"); }
/* --u is one engine pixel (the engine lays out at 1080 high) */
.si { position: absolute; inset: 0; overflow: hidden; container-type: size; font-family: "Montserrat", sans-serif;
  color: #fff; background: var(--studio-list-panel, rgba(31, 37, 55, .92)); --accent: var(--studio-list-accent, #a78bfa);
  --u: calc(100cqh / 1080); --spring: cubic-bezier(.25, 1.25, .5, 1); --settle: cubic-bezier(.25, .5, .4, 1); }
.si-arcs { position: absolute; inset: 0; width: 100%; height: 100%; opacity: .24;
  animation: si-arcs calc(25s / 30) linear var(--rings) forwards; }
/* the engine's texture: a faint network of lines over the card (a frame of its plexus clip) */
.si-plexus { position: absolute; inset: 0; background: url("../assets/plexus.jpg") center / cover; mix-blend-mode: screen; opacity: .04; }
.si-arcs circle { fill: none; stroke: var(--accent); }
.si-content { position: absolute; inset: 0; padding: calc(80 * var(--u)); display: flex; flex-direction: column;
  justify-content: center; align-items: center; }
.si-title { font-weight: 900; font-size: calc(var(--title) * var(--u)); line-height: 1.2; text-align: center;
  white-space: nowrap; margin-bottom: calc(var(--mb) * var(--u)); animation: si-out calc(10s / 30) linear var(--go) forwards; }
.si-rows { display: flex; flex-direction: column; gap: calc(var(--gap) * var(--u)); width: calc(var(--width) * 100%); }
.si-row { display: flex; align-items: center; gap: calc(var(--row-gap) * var(--u)); filter: blur(8px);
  animation: si-in calc(12s / 30) var(--spring) calc(var(--i) * var(--stagger)) both,
    si-leave calc(20s / 30) var(--settle) var(--go) forwards; }
.si-row.si-active { animation: si-in calc(12s / 30) var(--spring) calc(var(--i) * var(--stagger)) both,
    si-sharp var(--sharp-len) linear var(--sharp) forwards, si-lift calc(20s / 30) var(--settle) var(--go) forwards; }
.si-text, .si-num { position: relative; font-size: calc(var(--size) * var(--u)); font-weight: 700; line-height: 1.2;
  white-space: nowrap; transform-origin: 0 50%; }
.si-active .si-text, .si-active .si-num { font-weight: 900; animation: si-grow calc(20s / 30) var(--settle) var(--go) forwards; }
.si-dot { flex: none; width: calc(24 * var(--u)); height: calc(24 * var(--u)); border-radius: 50%; background: var(--accent); }
.si-active .si-dot { animation: si-out calc(4s / 30) linear var(--go) forwards, si-gone .01s linear var(--dot-gone) forwards; }
.si-num { min-width: calc(60 * var(--u)); color: rgba(255, 255, 255, .5); }
.si-active .si-num { animation: si-grow calc(20s / 30) var(--settle) var(--go) forwards, si-white .01s linear var(--white) forwards; }
.si-pill { position: absolute; left: 50%; top: 50%; width: 120%; height: 220%; border-radius: calc(16 * var(--u));
  background: rgba(52, 60, 78, .9); transform: translate(-50%, -50%) scaleX(.8); opacity: 0; z-index: -1;
  animation: si-pill calc(15s / 30) var(--spring) var(--pill) forwards; }
.si-tick { position: absolute; left: 50%; top: -90%; width: calc(56 * var(--u)); height: calc(56 * var(--u));
  border-radius: 50%; background: rgba(255, 255, 255, .15); display: grid; place-items: center;
  transform: translateX(-50%) scale(0); opacity: 0; animation: si-tick calc(12s / 30) var(--spring) var(--tick) forwards; }
.si-tick svg { width: 57%; height: 57%; }
.si-fall { position: absolute; inset: 0; overflow: hidden; animation: si-out calc(15s / 30) linear var(--fall-out) forwards; }
.si-fall i { position: absolute; top: 0; width: calc(var(--w) * var(--u)); height: calc(var(--h) * var(--u));
  border-radius: 3px; transform: translateY(calc((var(--h) + 40) * -1 * var(--u))); animation: si-fall linear both; }

@keyframes si-in { from { opacity: 0; transform: translateY(calc(30 * var(--u))); } }
@keyframes si-sharp { to { filter: blur(0); } }
@keyframes si-leave { 35% { opacity: 0; } to { opacity: 0; transform: translateY(calc(var(--leave) * var(--u))); } }
@keyframes si-lift { from { filter: blur(0); }
  to { filter: blur(0); transform: translate(calc(var(--shift) * var(--u)), calc(var(--lift) * var(--u))); } }
@keyframes si-grow { to { transform: scale(var(--grow)); transform-origin: 50% 50%; } }
/* the engine drops the active item's bullet once it has faded, so the text moves into its place */
@keyframes si-gone { to { width: 0; margin-right: calc(var(--row-gap) * -1 * var(--u)); } }
@keyframes si-white { to { color: #fff; } }
@keyframes si-out { to { opacity: 0; } }
@keyframes si-arcs { from { opacity: .24; } to { opacity: .41; } }
@keyframes si-pill { to { opacity: 1; transform: translate(-50%, -50%) scaleX(1); } }
@keyframes si-tick { to { opacity: 1; transform: translateX(-50%) scale(1); } }
@keyframes si-fall { from { transform: translateY(calc((var(--h) + 40) * -1 * var(--u))); } to { transform: translateY(calc(1130 * var(--u))); } }
</style>
