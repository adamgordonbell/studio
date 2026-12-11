<script setup lang="ts">
// A list panel over the top half with the host in the bottom half (Studio's `LIST … side=top`), as a slide.
// Items are grouped by the step that reveals them; the slide's first step is the host alone, full frame, and
// its last step (`out` by default) hands the frame back:
//
//   steps: [start, rounds, verdict, out]
//   <ListPanel title="Tabs vs Spaces" :items="{ rounds: ['Round 1', 'Round 2'], verdict: ['The Verdict'] }" />
//
// The host is the region `host`: `> active deck pip=head pos=region:host`.
import { computed } from 'vue'
import { useStep } from '../composables/step'
const props = withDefaults(defineProps<{ title: string; items: Record<string, string[]>; region?: string; out?: string }>(),
  { region: 'host', out: 'out' })
const { steps, past } = useStep()
const rows = computed(() => Object.entries(props.items).flatMap(([at, texts]) => texts.map((text) => ({ at, text }))))
const open = computed(() => past(steps.value[1] ?? '') && !past(props.out))
</script>

<template>
  <div class="lp" :class="{ 'lp-open': open }">
    <Region :id="region" class="lp-host" />
    <Over>
      <div class="lp-panel">
        <div class="lp-title">{{ title }}</div>
        <template v-for="(row, i) in rows" :key="i">
          <div v-if="past(row.at)" class="lp-row"><span class="lp-dot" /><span>{{ row.text }}</span></div>
        </template>
      </div>
    </Over>
  </div>
</template>

<style scoped>
@font-face { font-family: "Montserrat"; font-weight: 600; src: url("../fonts/Montserrat-SemiBold.ttf"); }
@font-face { font-family: "Montserrat"; font-weight: 900; src: url("../fonts/Montserrat-Black.ttf"); }
/* sizes are the engine's TopPanel at 1080 high (--u is one of its pixels). The split is a cut, as the engine's is;
   the panel fades in over it and fades out over the full-frame host. */
.lp { position: absolute; inset: 0; container-type: size; font-family: "Montserrat", sans-serif; color: #fff;
  --u: calc(100cqh / 1080); --ease: cubic-bezier(.65, 0, .35, 1); }
.lp-host { position: absolute; left: 0; right: 0; bottom: 0; height: 100%; }
.lp-open .lp-host { height: 50%; }
.lp-panel { position: absolute; left: 0; right: 0; top: 0; height: 50%; box-sizing: border-box;
  padding: calc(80 * var(--u)); display: flex; flex-direction: column; justify-content: center;
  background: var(--studio-list-panel, rgba(31, 37, 55, .92)); box-shadow: 0 4px 40px rgba(0, 0, 0, .4);
  opacity: 0; transform: translateY(calc(-60 * var(--u))); transition: opacity .5s linear, transform .5s linear; }
.lp-open .lp-panel { opacity: 1; transform: none; transition: opacity .2s linear, transform .2s ease-out; }
.lp-title { font-weight: 900; font-size: calc(48 * var(--u)); line-height: 1.2; margin-bottom: calc(80 * var(--u)); }
.lp-row { display: flex; align-items: center; gap: calc(32 * var(--u)); margin-bottom: calc(36 * var(--u));
  font-weight: 600; font-size: calc(48 * var(--u)); line-height: 1.35; animation: lp-row .25s ease-out both; }
.lp-dot { flex: none; width: calc(40 * var(--u)); height: calc(40 * var(--u)); border-radius: 50%;
  background: var(--studio-list-accent, #a78bfa); animation: lp-dot .25s ease-out both; }
@keyframes lp-row { from { opacity: 0; transform: translateY(calc(30 * var(--u))); } }
@keyframes lp-dot { from { transform: scale(.5); } }
</style>
