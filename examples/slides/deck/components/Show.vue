<script setup lang="ts">
// Shown from click `from` up to (not including) click `to`, fading up as it arrives. A click range, not a timer:
// Studio captures a deck one click at a time, so a timer that ran across clicks would restart at each one.
import { computed } from 'vue'
import { useSlideContext } from '@slidev/client'

const props = defineProps<{ from?: number; to?: number }>()
const { $clicks } = useSlideContext()
const on = computed(() => $clicks.value >= (props.from ?? 0) && (props.to === undefined || $clicks.value < props.to))
</script>

<template>
  <div class="sh-fade" :class="{ on }"><slot /></div>
</template>
