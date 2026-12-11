<script setup lang="ts">
// A hole in the slide for Studio to fill with a video: `pos=region:<id>` on a shot, or
// `pip=head pos=region:<id>` on an active. Lay it out like any element (CSS, v-click, transitions);
// the deck renderer records its box, corners and opacity on every frame and Studio places the video
// there, so it pops in, moves and fades with the slide. Previewing the deck alone shows the outline.
// A CSS `filter: blur()` on it (or around it) blurs the video. `frame`: the video stays where it is at full
// frame and the region is a window onto it, so a growing circle is an iris and a moving edge is a wipe.
defineProps<{ id: string; frame?: boolean }>()
</script>

<template>
  <div class="studio-region" :data-studio-region="id" :data-studio-fit="frame ? 'frame' : undefined"><span>{{ id }}</span></div>
</template>

<style scoped>
.studio-region { background: #0f0c1a; outline: 2px dashed rgba(166, 151, 252, .6); outline-offset: -2px;
  display: flex; align-items: center; justify-content: center; overflow: hidden; }
.studio-region span { font: 600 .8rem "Fira Code", monospace; color: rgba(166, 151, 252, .6); }
</style>
