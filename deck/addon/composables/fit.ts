// Fit one line of text to a width, for slide components. Measures with the font itself (canvas measureText after
// document.fonts.load), not the element: under Studio's capture a component can mount before the slide is laid out
// or the font has loaded, so scrollWidth / getBoundingClientRect at mount read the wrong size and the text comes out
// too big or too small with no error.
//
//   const el = ref<HTMLElement>()
//   const size = useFitText(el, () => props.text, { width: 980 * 0.85 - 60, max: 551 * 0.12 })
//   <div ref="el" :style="{ fontSize: size + 'px' }">{{ text }}</div>
//
// The weight and family come from the element's computed style, so the CSS stays the one place that says them.
// `width` is the room for the text alone (take any padding off it).
import { onMounted, ref, watch, type Ref } from 'vue'

export async function measureText(text: string, font: string): Promise<number> {
  await document.fonts.load(font, text)
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.font = font
  return ctx.measureText(text).width
}

export function useFitText(
  el: Ref<HTMLElement | undefined>,
  text: () => string,
  opts: { width: number; max: number; min?: number },
): Ref<number> {
  const size = ref(opts.max)
  async function fit() {
    const e = el.value
    if (!e) return
    const cs = getComputedStyle(e)
    const w = await measureText(text(), `${cs.fontStyle} ${cs.fontWeight} ${opts.max}px ${cs.fontFamily}`)
    size.value = w > 0 ? Math.max(opts.min ?? 10, Math.min(opts.max, (opts.max * opts.width) / w)) : opts.max
  }
  onMounted(fit)
  watch(text, fit)
  return size
}
