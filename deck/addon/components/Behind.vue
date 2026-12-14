<script setup lang="ts">
// What the slide draws BEHIND the person in the camera's hole: a word or a card that sits over the camera's own
// background (the street) but under the person. Studio captures it as a third pass, alone with alpha (like <Over>),
// and lays it just above the camera in its hole; the camera's person matte is drawn again over it (src/deck/over.ts
// attachDeckPass, docs/layers.md occluders). Outside a hole it is simply over the slide.
// In the base pass, and when you click through the deck alone, it shows like any other element.
// It adds no box of its own (display: contents), so children lay out as if it weren't there.
</script>

<template>
  <div class="studio-behind" data-studio-behind><slot /></div>
</template>

<style scoped>
.studio-behind {
  display: contents;
}
</style>
