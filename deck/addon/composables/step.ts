// Named steps (studio docs/msm-spec.md, the deck verbs): a slide lists its clicks by
// name in its frontmatter, `steps: [merge, dev, approve]`, the script says `step approve`, and the slide reads the
// name back instead of comparing click numbers:
//
//   const { step, at, past } = useStep()
//   <div :class="{ on: past('approve') }">     (shown from the approve step on)
//
// Step k is click k, so the first name is the slide's state before any click.
import { computed, onUnmounted } from 'vue'
import { useSlideContext } from '@slidev/client'

export function useStep() {
  const { $clicks, $frontmatter, $clicksContext } = useSlideContext()
  const steps = computed<string[]>(() => (Array.isArray($frontmatter.steps) ? $frontmatter.steps.map(String) : []))
  // the steps are the slide's clicks, so it needs no `clicks:` beside them
  if (steps.value.length > 1 && $frontmatter.clicks == null) {
    const key = `studio-steps-${Math.random().toString(36).slice(2)}`
    $clicksContext.register(key, { max: steps.value.length - 1, delta: 0 })
    onUnmounted(() => $clicksContext.unregister(key))
  }
  const index = (name: string) => {
    const k = steps.value.indexOf(name)
    if (k < 0) console.warn(`[studio] no step "${name}" on this slide (steps: ${steps.value.join(', ')})`)
    return k
  }
  return {
    steps,
    /** the current step's name ('' past the last named one) */
    step: computed(() => steps.value[$clicks.value] ?? ''),
    /** on exactly this step */
    at: (name: string) => $clicks.value === index(name),
    /** on this step or after it */
    past: (name: string) => $clicks.value >= index(name),
  }
}
