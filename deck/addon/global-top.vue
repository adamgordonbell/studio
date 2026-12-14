<script setup lang="ts">
// The deck's persistent holes: one Region per <Hole> id, kept on screen across slide changes (Slidev's global
// layer), so the camera in it is one thing the whole video. Each slide's <Hole> placeholders say where it goes:
//   - the next slide has one too: the hole morphs there with CSS (size, place, corners, ring), whatever the
//     slide's own transition does to the rest of the slide, which fades or pushes underneath it;
//   - the next slide has none: the hole leaves, and comes back when a slide has one again. As Studio's PiP
//     (pip-anim): `scale` shrinks to 85% while fading (250 ms out, 300 ms in), `fade` only fades, `none` cuts.
// Headmatter: `holeMorph: 0.6` (seconds), `holeAnim: scale | fade | none`.
// It watches the slide and click, and the slides' DOM, rather than polling every frame: Studio's capture counts
// a pending animation frame as motion, so a deck with no <Hole> must cost nothing here.
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { configs, useNav } from "@slidev/client";
import Region from "./components/Region.vue";

type Box = { left: number; top: number; width: number; height: number; radius: string; ring: string; cut: number };
type Hole = { box: Box; present: boolean; instant: boolean };

const cfg = configs as { holeMorph?: number; holeAnim?: string };
const morph = computed(() => `${cfg.holeMorph ?? 0.6}s`);
const anim = computed(() => cfg.holeAnim ?? "scale");
const ease = "cubic-bezier(.3, 0, .2, 1)";

const nav = useNav();
const layer = ref<HTMLElement>();
const holes = reactive<Record<string, Hole>>({});

// a placeholder's box in the slide's own layout (offsets, not the screen: a slide pushing in is not where it lands)
function boxOf(el: HTMLElement, slide: HTMLElement): Box {
  let left = 0;
  let top = 0;
  for (let e: HTMLElement | null = el; e && e !== slide; e = e.offsetParent as HTMLElement | null) {
    left += e.offsetLeft;
    top += e.offsetTop;
  }
  const cs = getComputedStyle(el);
  const cut = Number(el.dataset.studioCut ?? 0) || 0;
  return {
    left,
    top,
    width: el.offsetWidth,
    height: el.offsetHeight,
    radius: cs.borderRadius,
    ring: cs.boxShadow,
    cut,
  };
}
const same = (a: Box, b: Box) =>
  a.left === b.left &&
  a.top === b.top &&
  a.width === b.width &&
  a.height === b.height &&
  a.radius === b.radius &&
  a.ring === b.ring &&
  a.cut === b.cut;

let queued = false;
function update() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    const slide = document.querySelector<HTMLElement>(`#slideshow [data-slidev-no="${nav.currentSlideNo.value}"]`);
    const want: Record<string, Box> = {};
    if (slide)
      for (const el of Array.from(slide.querySelectorAll<HTMLElement>("[data-studio-hole]")))
        if (el.offsetParent) want[el.dataset.studioHole!] = boxOf(el, slide);
    for (const id of new Set([...Object.keys(holes), ...Object.keys(want)])) {
      const h = holes[id];
      const box = want[id];
      if (box && !h) {
        // first time on screen: in place, then in
        holes[id] = { box, present: false, instant: true };
        bringIn(id);
      } else if (box && h.present) {
        if (!same(h.box, box)) h.box = box; // morph
      } else if (box && !h.present) {
        h.box = box;
        h.instant = true;
        bringIn(id);
      } else if (!box && h && h.present) {
        h.present = false; // out, where it is
      }
    }
  });
}
// let the browser lay the hole out where it starts (small, clear), then animate it in
function bringIn(id: string) {
  nextTick(() => {
    void layer.value?.offsetWidth;
    const h = holes[id];
    h.instant = false;
    h.present = true;
  });
}

function style(h: Hole) {
  const t = morph.value;
  const outIn = h.present ? ".3s cubic-bezier(.33, 1, .68, 1)" : ".25s cubic-bezier(.32, 0, .67, 0)";
  const shrink = anim.value === "scale" && !h.present ? "scale(.85)" : "none";
  return {
    left: `${h.box.left}px`,
    top: `${h.box.top}px`,
    width: `${h.box.width}px`,
    height: `${h.box.height}px`,
    borderRadius: h.box.radius,
    boxShadow: h.box.ring,
    // the cut-out line (Hole cutout), read by Studio's capture per frame; registered below so it morphs too
    "--studio-cut": String(h.box.cut),
    opacity: h.present ? 1 : 0,
    transform: shrink,
    transition:
      h.instant || anim.value === "none"
        ? "none"
        : [
            ...["left", "top", "width", "height", "border-radius", "box-shadow", "--studio-cut"].map(
              (p) => `${p} ${t} ${ease}`,
            ),
            `opacity ${outIn}`,
            `transform ${outIn}`,
          ].join(", "),
  };
}

let observer: MutationObserver | undefined;
onMounted(() => {
  watch([nav.currentSlideNo, nav.clicks], update, { immediate: true });
  observer = new MutationObserver(update);
  const show = document.getElementById("slideshow") ?? document.body;
  observer.observe(show, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class"] });
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div ref="layer" class="studio-holes">
    <Region v-for="(h, id) in holes" :id="String(id)" :key="id" class="studio-hole" :style="style(h)" />
  </div>
</template>

<style>
@property --studio-cut {
  syntax: "<number>";
  inherits: false;
  initial-value: 0;
}
</style>

<style scoped>
.studio-holes {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.studio-hole {
  position: absolute;
  transform-origin: 50% 50%;
}
/* The holes sit on the layer above the slides, so in a preview the region's filled placeholder would cover the
   slide's own graphics (name card, lists…): show only the outline here. Capture makes regions clear anyway. */
.studio-hole.studio-region {
  background: transparent;
}
</style>
