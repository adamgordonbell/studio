<script setup lang="ts">
// Where this slide wants the camera: a placeholder the deck's one persistent hole moves to (global-top.vue).
// Lay it out and style it like a <Region> (position, size, border-radius, box-shadow for a ring); it draws
// nothing itself. On a slide change the hole morphs from the last slide's placeholder to this one (size, place,
// corners, ring); a slide with no <Hole> sends the camera out, and the next slide with one brings it back.
//   <Hole style="left:63%; top:20%; width:32%; height:60%; border-radius:22px; box-shadow:0 0 0 5px #b9a9f5" />
// The script fills it like any region: `> active deck pip=head pos=region:host`.
// `id`: a hole other than "host" (one persistent hole per id).
withDefaults(defineProps<{ id?: string }>(), { id: 'host' })
</script>

<template>
  <div class="studio-hole-target" :data-studio-hole="id" />
</template>

<style scoped>
.studio-hole-target { position: absolute; visibility: hidden; pointer-events: none; }
</style>
