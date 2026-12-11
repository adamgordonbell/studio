<script setup lang="ts">
// One slide, one hole, a list of looks: each click moves the same hole (Region "host") to the next look with
// CSS transitions, so its size, place, corners and ring are animated for real (a square's corners round into a
// circle), not cross-faded between two slides. The ground and the text of each look fade between steps.
import { computed } from 'vue'
import { useSlideContext } from '@slidev/client'
type Look = { box: Record<string, string>; ring?: string; bg: string; title?: string; items?: string[]; text?: Record<string, string>; fade?: boolean }
const props = defineProps<{ looks: Look[] }>()
const { $clicks } = useSlideContext()
const at = computed(() => Math.min($clicks.value, props.looks.length - 1))
const look = computed(() => props.looks[at.value])
</script>

<template>
  <div class="sh">
    <div v-for="(l, i) in looks" :key="'bg' + i" class="sh-bg" :style="{ background: l.bg, opacity: i === at ? 1 : 0 }" />
    <div v-for="(l, i) in looks" :key="'t' + i" class="sh-text" :style="{ ...(l.text ?? {}), opacity: i === at ? 1 : 0 }">
      <div v-if="l.title" class="m-h" v-html="l.title" />
      <ul v-if="l.items" class="m-l"><li v-for="it in l.items" :key="it">{{ it }}</li></ul>
    </div>
    <Region id="host" class="sh-host" :style="{ ...look.box, boxShadow: look.ring ?? '0 0 0 0 transparent' }" />
    <Over><div class="sh-fade" :style="{ opacity: look.fade ? 1 : 0 }" /></Over>
  </div>
</template>

<style scoped>
.sh { position: absolute; inset: 0; overflow: hidden; }
.sh-bg { position: absolute; inset: 0; transition: opacity .6s; }
.sh-text { position: absolute; padding: 6% 5%; color: #fff; transition: opacity .45s; }
.sh-host { position: absolute; transition: left .6s, top .6s, width .6s, height .6s, border-radius .6s, box-shadow .6s;
  transition-timing-function: cubic-bezier(.3, 0, .2, 1); }
.sh-fade { position: absolute; left: 37%; top: 0; bottom: 0; width: 32%; background: linear-gradient(90deg, rgba(20,27,43,0), #141b2b); transition: opacity .6s; }
</style>
