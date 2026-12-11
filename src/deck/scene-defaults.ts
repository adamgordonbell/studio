// Scene defaults for decks: what a script gets without writing a cue for it.
//
//   > slide agenda
//   So I want to put them **head-to-head** on my own GPU, and see **where one shines** and one struggles.
//
// A `> slide <name>` on its own line opens a scene on that slide. From there:
//   - the deck comes on screen with the camera in the slide's hole (resolve.ts adds the `active`);
//   - each bold phrase with no cue of its own is the next click, until the slide runs out of clicks
//     (a `[spoken|shown]` spelling fix is numbered like a bold phrase but is never a click);
//   - a slide with `exit: <step>` in its frontmatter plays that step DECK_EXIT_MS before the deck leaves
//     (the next `active` that doesn't show it), and bold phrases never click into it.
// A `> [n]: slide <name>` on a bold phrase opens a scene the same way from that phrase on, without bringing the
// deck on screen: the paragraph's later bold phrases that carry no cue of their own are its clicks, timed exactly
// as written `click` cues are. That scene ends with its paragraph.
// A paragraph with its own click/step cues is left as written: the defaults stop there.
// Runs on the compiler's phrases right after resolve, so the cues it adds are snapped, padded and
// materialized like written ones.
import type { Phrase } from "../types/timeline";
import { DECK_PAD_MS } from "../verb-registry";
import type { DeckIndex } from "./materialize";

/** How long before the deck leaves the screen its slide's exit step fires. */
export const DECK_EXIT_MS = 500;

export interface SceneDeck {
  name: string;
  index: DeckIndex;
  /** `VIDEO deck slides.md pad=<s>`: how far from its word an implied click fires (default DECK_PAD_MS) */
  padMs?: number;
}

type Rec = Record<string, unknown> & { verb: string; anchor: number | "^"; padStart?: number };

interface Scene {
  deck: SceneDeck;
  click: number;
  /** the last click a bold phrase may reach */
  max: number;
  exit?: string;
  /** opened by a `> [n]: slide` on a phrase: its clicks are timed as written ones (default pad, settled) */
  inline: boolean;
}

export function deckSceneDefaults(phrases: Phrase[], decks: SceneDeck[]): void {
  if (decks.length === 0) return;
  const deckOf = (name: unknown, pip: unknown) => decks.find((d) => d.name === name || d.name === pip);
  // the deck on screen (and since when), from the last `active`
  let shown: SceneDeck | undefined;
  let onsetMs = 0;
  let scene: Scene | null = null;

  for (const p of phrases) {
    const actions = p.actions as unknown as Rec[];
    const added: Rec[] = [];
    const baseOf = (anchor: number | "^") =>
      anchor === "^" ? p.startMs : p.anchors.find((x) => x.index === anchor)?.startMs;
    const leave = (anchor: number | "^", pad: number) => {
      if (scene?.exit)
        added.push({
          anchor,
          verb: "step",
          stepName: scene.exit,
          deck: scene.deck.name,
          noSettle: true,
          padStart: pad - DECK_EXIT_MS,
        });
      scene = null;
    };

    // a standalone `> active …` above the paragraph
    const head = /^(\S+)(?:.*\bpip=(\S+))?/.exec(p.directives.active ?? "");
    const first = actions.every((a) => a.verb !== "active" || a.anchor !== "^");
    if (head && first) {
      const now = deckOf(head[1], head[2]);
      const pad = p.directivePads?.active ?? 0;
      if (shown && !now) leave("^", pad);
      if (now && !shown) onsetMs = p.startMs + pad;
      shown = now;
    }

    const manual = actions.some((a) => a.verb === "click" || a.verb === "step");
    // a scene opened on a phrase is its paragraph's
    if ((scene as Scene | null)?.inline) scene = null;
    // the phrases that carry a cue do what the cue says: they aren't a click
    const cued = new Set(actions.map((a) => a.anchor));
    interface Ev {
      t: number;
      order: number;
      run: () => void;
    }
    const events: Ev[] = [];
    for (const a of actions) {
      const base = baseOf(a.anchor);
      if (base === undefined) continue;
      if (a.verb === "active") {
        const pad = a.padStart ?? 0;
        events.push({
          t: base + pad,
          order: 0,
          run: () => {
            const now = deckOf(a.name, a.pip);
            if (shown && !now) leave(a.anchor, pad);
            if (now && !shown) onsetMs = base + pad;
            shown = now;
          },
        });
      } else if (a.verb === "slide") {
        const inline = a.anchor !== "^";
        events.push({
          t: base,
          order: 1,
          run: () => {
            const deck = decks.find((d) => d.name === a.deck) ?? (decks.length === 1 ? decks[0] : undefined);
            scene = null;
            if (!deck || (!inline && shown !== deck)) return;
            const slide = typeof a.slideName === "string" ? deck.index.names[a.slideName] : (a.slide as number);
            if (!slide) return; // an unknown name is reported by deckCues
            const steps = deck.index.steps[slide - 1];
            const exit = deck.index.exit[slide - 1];
            const click =
              typeof a.stepName === "string" ? (steps?.indexOf(a.stepName) ?? 0) : ((a.click as number) ?? 0);
            const last = steps ? steps.length - 1 : (deck.index.clicks[slide - 1] ?? Infinity);
            scene = { deck, click, max: exit && steps?.includes(exit) ? steps.indexOf(exit) - 1 : last, exit, inline };
          },
        });
      }
    }
    for (const anchor of p.anchors) {
      events.push({
        t: anchor.startMs,
        order: 2,
        run: () => {
          if (!scene || scene.click >= scene.max || cued.has(anchor.index) || anchor.rewrite) return;
          if (manual) {
            scene.max = scene.click; // the paragraph drives the deck itself: no more implied clicks in this scene
            return;
          }
          scene.click++;
          const base = scene.deck.padMs ?? DECK_PAD_MS;
          // a scene the script opened with `> slide` never clicks before the deck is on screen
          const pad = scene.inline ? base : Math.max(base, onsetMs - anchor.startMs);
          added.push({
            anchor: anchor.index,
            verb: "click",
            count: 1,
            deck: scene.deck.name,
            ...(scene.inline ? {} : { noSettle: true }),
            padStart: pad,
          });
        },
      });
    }
    events.sort((x, y) => x.t - y.t || x.order - y.order);
    for (const e of events) e.run();

    for (const a of added) {
      const anchor = a.anchor === "^" ? undefined : p.anchors.find((x) => x.index === a.anchor);
      a.startMs = anchor ? anchor.startMs : p.startMs;
      if (anchor?.endMs != null) a.endMs = anchor.endMs;
    }
    p.actions.push(...(added as unknown as Phrase["actions"]));
  }
}
