<script setup lang="ts">
defineProps<{ label: string }>()
</script>

<template>
  <div class="badge"><Inner />{{ label }}</div>
</template>

<style scoped>
.badge { position: absolute; left: 30%; top: 40%; padding: 1rem 2rem; background: #4c28a0; color: #fff; font: 700 3rem Montserrat, sans-serif; border-radius: 12px; }
</style>
