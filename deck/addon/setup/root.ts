// Exposes Slidev's nav for Studio's deck renderer (window.__slidev__ only exists in dev), and makes a slide's
// `transition` also play when that slide ARRIVES going forward.
//
// Slidev's own rule: going forward to slide N it plays the transition of slide N-1 (the slide before N in the
// file, wherever the deck was), and going backward to N it plays N's own. A video jumps around the deck, and a
// card that says `transition: flash` is meant to flash in however it is reached; under Slidev's rule alone it
// would only do so when reached from a later slide. Slidev lets a transition name two halves,
// `forward | backward`, so each slide's forward half becomes the next slide's transition when that slide has
// one, and stays its own otherwise (Slidev's rule: leaving a flash slide by one step still flashes).
import { defineRootSetup } from "@slidev/types";
import { configs, useNav } from "@slidev/client";

// Slidev's own directional pairs (client/logic/transition.ts)
const PAIRS: Record<string, string> = {
  "slide-left": "slide-left | slide-right",
  "slide-right": "slide-right | slide-left",
  "slide-up": "slide-up | slide-down",
  "slide-down": "slide-down | slide-up",
};
type T = string | { name?: string } | undefined;
const half = (t: T, backward: boolean): string => {
  const name = (typeof t === "string" ? t : t?.name) ?? "";
  const pair = name.includes("|") ? name : (PAIRS[name] ?? name);
  if (!pair.includes("|")) return pair.trim();
  const [f, b] = pair.split("|").map((s) => s.trim());
  return backward ? b : f;
};

export default defineRootSetup(() => {
  const nav = useNav();
  (window as unknown as { __nav: unknown }).__nav = nav;
  const slides = nav.slides.value;
  const own: T[] = slides.map(
    (s) => (s.meta as { transition?: T }).transition ?? (configs as { transition?: T }).transition,
  );
  // a transition written as an object (with its own durations or classes) is left as Slidev reads it
  if (own.some((t) => t && typeof t !== "string")) return;
  slides.forEach((s, k) => {
    const next = half(own[k + 1], false);
    // the slide after this one coming on, else this one going off
    const arriveForward = next && next !== "none" ? next : half(own[k], false);
    const arriveBackward = half(own[k], true); // this slide, coming back on
    // meta.transition is a getter over the slide's frontmatter, which is the object to change
    // Slidev starts a view transition only for the bare name, not a `forward | backward` pair
    (s.meta.slide.frontmatter as { transition?: T }).transition =
      arriveForward === arriveBackward && arriveForward
        ? arriveForward
        : `${arriveForward || "none"} | ${arriveBackward || "none"}`;
  });
});
