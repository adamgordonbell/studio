<script setup lang="ts">
// Footage the slide owns: a looping background, a texture, a decorative clip.
//
//   <Clip src="shared/shots/golden-bokeh.mp4" loop class="absolute inset-0" />
//   <Over> … the card's text … </Over>
//
// Clicking through the deck alone, it plays the file. In a Studio render it is a hole (a region) that says which
// file it is for: Studio records that with the region as it captures the slide, and plays the real file there at
// full quality, for as long as the slide shows it, with the slide's <Over> content on top (studio
// src/deck/clip.ts). Lay it out like any element: it moves and fades with the slide. `src` is a path in the
// project, as a script would write it (shared/…, brand/…, or a file in media/); it can be bound (:src).
// The person on camera and screen recordings are the script's to place (<Region>), not the slide's.
import { computed, ref } from 'vue'
import { useSlideContext } from '@slidev/client'

const props = defineProps<{ src: string; id?: string; loop?: boolean }>()
// the same id Studio derives (src/deck/clip.ts clipId)
const rid = computed(() => props.id ?? 'clip-' + props.src.replace(/^.*\//, '').replace(/\.[^.]*$/, '').replace(/[^\w]+/g, '-'))

// the dev server reads the file from the project folder (the deck's parent), or its media/ folder
const { $route } = useSlideContext()
const deckDir = (($route?.meta?.slide as { filepath?: string } | undefined)?.filepath ?? '').replace(/\/[^/]*$/, '')
const tries = deckDir ? [`/@fs${deckDir}/../${props.src}`, `/@fs${deckDir}/../media/${props.src}`] : []
const n = ref(0)
</script>

<template>
  <div class="studio-clip" :data-studio-region="rid" :data-studio-clip="src" :data-studio-clip-loop="loop ? '' : undefined">
    <video v-if="n < tries.length" :key="n" :src="tries[n]" autoplay muted playsinline :loop="loop" @error="n++" />
    <span v-else>{{ src }}</span>
  </div>
</template>

<style scoped>
.studio-clip { background: #0f0c1a; overflow: hidden; display: flex; align-items: center; justify-content: center; }
.studio-clip video { width: 100%; height: 100%; object-fit: cover; }
.studio-clip span { font: 600 .8rem "Fira Code", monospace; color: rgba(166, 151, 252, .6); }
</style>
