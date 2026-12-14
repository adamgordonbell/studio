<script setup lang="ts">
// Where this slide wants the camera: a placeholder the deck's one persistent hole moves to (global-top.vue).
// Lay it out and style it like a <Region> (position, size, border-radius, box-shadow for a ring); it draws
// nothing itself. On a slide change the hole morphs from the last slide's placeholder to this one (size, place,
// corners, ring); a slide with no <Hole> sends the camera out, and the next slide with one brings it back.
//   <Hole style="left:63%; top:20%; width:32%; height:60%; border-radius:22px; box-shadow:0 0 0 5px #b9a9f5" />
// The script fills it like any region: `> active deck pip=head pos=region:host`.
// `id`: a hole other than "host" (one persistent hole per id).
// `cutout`: draw the camera through its person matte, so the slide shows around the person instead of the room.
//   `cutout` alone is all of it (a green screen); `cutout="20%"` (or "above:20%") only above that line, a share of
//   the hole's height from its top: below it the whole picture, above it only the person, so the head breaks out
//   of a band whose top is the line. Make the hole taller than the band by that much. The line morphs with the hole.
import { computed } from "vue";
const props = withDefaults(defineProps<{ id?: string; cutout?: boolean | string }>(), {
  id: "host",
  cutout: undefined,
});
const cut = computed(() => {
  const c = props.cutout;
  if (c === undefined || c === false) return undefined;
  if (c === true || c === "") return 1;
  const m = /([\d.]+)\s*%/.exec(String(c));
  return m ? Math.min(1, Math.max(0, parseFloat(m[1]) / 100)) : 1;
});
</script>

<template>
  <div class="studio-hole-target" :data-studio-hole="id" :data-studio-cut="cut" />
</template>

<style scoped>
.studio-hole-target {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
}
</style>
