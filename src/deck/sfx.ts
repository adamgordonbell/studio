// Sounds that belong to a slide, declared where the slide's look is declared: its frontmatter.
//
//   ---
//   name: section-1
//   sfx: whoosh                     # plays when the script goes to this slide
//   ---
//   ---
//   name: takeaways
//   sfx: { in: whoosh, i1: pop, i2: pop, "*": click }   # per step by name ("in" = arriving; "*" = any other step)
//   ---
//
// Every `slide`, `click` and `step` cue (written or implied by a scene) that lands on a state with a sound gets an
// `sfx` action at the same word with the same pad, so the sound moves with the cue. A sound is a name under the
// project's `sfx/` or `media/sfx/`, else the brand's (`brand/sfx/<name>`); the script never mentions it.
// Runs right after scene-defaults, on the compiler's phrases.
import type { Phrase } from "../types/timeline";
import { DECK_PAD_MS } from "../verb-registry";
import type { SceneDeck } from "./scene-defaults";

type Rec = Record<string, unknown> & { verb: string; anchor: number | "^"; padStart?: number };

export function deckSfx(phrases: Phrase[], decks: SceneDeck[], resolve: (name: string) => string | undefined): void {
  const sounding = decks.filter((d) => d.index.sfx?.some(Boolean));
  if (sounding.length === 0) return;
  const state = new Map<string, { slide: number; click: number }>();
  const missing = new Set<string>();

  for (const p of phrases) {
    const actions = p.actions as unknown as Rec[];
    const baseOf = (anchor: number | "^") =>
      anchor === "^" ? p.startMs : p.anchors.find((x) => x.index === anchor)?.startMs;
    const cues = actions
      .filter((a) => a.verb === "slide" || a.verb === "click" || a.verb === "step")
      .map((a, i) => ({ a, i, t: (baseOf(a.anchor) ?? p.startMs) + (a.padStart ?? DECK_PAD_MS) }))
      .sort((x, y) => x.t - y.t || x.i - y.i);
    const added: Rec[] = [];
    for (const { a } of cues) {
      const deck = sounding.find((d) => d.name === a.deck) ?? (decks.length === 1 ? sounding[0] : undefined);
      if (!deck) continue;
      const cur = state.get(deck.name) ?? { slide: 1, click: 0 };
      let arriving = false;
      if (a.verb === "slide") {
        const slide = typeof a.slideName === "string" ? deck.index.names[a.slideName] : (a.slide as number);
        if (!slide) continue;
        const steps = deck.index.steps[slide - 1];
        cur.slide = slide;
        cur.click =
          typeof a.stepName === "string" ? Math.max(0, steps?.indexOf(a.stepName) ?? 0) : ((a.click as number) ?? 0);
        arriving = true;
      } else if (a.verb === "step") {
        const k = deck.index.steps[cur.slide - 1]?.indexOf(a.stepName as string) ?? -1;
        if (k < 0) continue;
        cur.click = k;
      } else cur.click += (a.count as number) ?? 1;
      state.set(deck.name, cur);

      const sounds = deck.index.sfx?.[cur.slide - 1];
      if (!sounds) continue;
      const step = deck.index.steps[cur.slide - 1]?.[cur.click] ?? String(cur.click);
      const name = arriving ? sounds.in : (sounds[step] ?? sounds["*"]);
      if (!name || name === "none") continue;
      const src = resolve(name);
      if (!src) {
        missing.add(name);
        continue;
      }
      const anchor = a.anchor === "^" ? undefined : p.anchors.find((x) => x.index === a.anchor);
      added.push({
        anchor: a.anchor,
        verb: "sfx",
        src,
        padStart: a.padStart ?? DECK_PAD_MS,
        startMs: anchor ? anchor.startMs : p.startMs,
      });
    }
    p.actions.push(...(added as unknown as Phrase["actions"]));
  }
  if (missing.size)
    throw new Error(
      `Deck sounds not found: ${[...missing].join(", ")} (looked in sfx/, media/sfx/ and brand/sfx/ for <name>.mp3 or .wav)`,
    );
}
