<script setup lang="ts">
// What the slide draws ON TOP of Studio's videos: an arrow over a screen capture in a region, bullets over a
// looping background. Studio renders the deck a second time with only <Over> content visible, on a transparent
// background, and lays that pass above the videos that fill the deck's regions (studio src/deck/over.ts).
// In the base pass, and when you click through the deck alone, it shows like any other element.
// It adds no box of its own (display: contents), so children lay out as if it weren't there.
</script>

<template>
  <div class="studio-over" data-studio-over><slot /></div>
</template>

<style scoped>
.studio-over { display: contents; }
</style>
