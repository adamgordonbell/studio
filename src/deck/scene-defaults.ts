// Scene defaults for decks: what a script gets without writing a cue for it.
//
//   > slide agenda
//   So I want to put them _head-to-head_ on my own GPU, and see _where one shines_ and one struggles.
//
// An `_italic_` phrase is a click: in a scene it advances the deck at its first word, with no cue line. A `**bold**`
// phrase only marks a time and never clicks; a written `> [n]: click` or `step` on it does.
// A `> slide <name>` on its own line opens a scene on that slide. From there:
//   - the deck comes on screen with the camera in the slide's hole (resolve.ts adds the `active`);
//   - each italic phrase is the next click, until the slide runs out of clicks (a compile warning past that);
//   - a slide with `exit: <step>` in its frontmatter plays that step DECK_EXIT_MS before the deck leaves
//     (the next `active` that doesn't show it), and italic phrases never click into it.
// A `> [n]: slide <name>` on a phrase opens a scene the same way from that phrase on, without bringing the deck on
// screen: the paragraph's later italic phrases are its clicks, timed exactly as written `click` cues are. That scene
// ends with its paragraph.
// Written `click`/`step` cues and italic clicks add up, in time order: a written one moves the scene's place, so
// the italic ones after it stop at the slide's last click. An italic phrase that carries its own `click`, `step` or
// `slide` cue clicks only as that cue says; one with any other cue (`jump`, `sfx`) still clicks.
// Runs on the compiler's phrases right after resolve, so the cues it adds are snapped, padded and
// materialized like written ones.
import type { Phrase } from "../types/timeline";
import { DECK_PAD_MS } from "../verb-registry";
import type { DeckIndex } from "./materialize";
import type { LintWarning } from "../planner/lint";

/** How long before the deck leaves the screen its slide's exit step fires. */
export const DECK_EXIT_MS = 500;

export interface SceneDeck {
  name: string;
  index: DeckIndex;
  /** `VIDEO deck slides.md pad=<s>`: how far from its word an italic click fires (default DECK_PAD_MS) */
  padMs?: number;
}

type Rec = Record<string, unknown> & { verb: string; anchor: number | "^"; padStart?: number };

interface Scene {
  deck: SceneDeck;
  slide: number;
  click: number;
  /** the last click an italic phrase may reach */
  max: number;
  exit?: string;
  /** opened by a `> [n]: slide` on a phrase: its clicks are timed as written ones (default pad, settled) */
  inline: boolean;
}

/** Adds each scene's italic clicks and exit step to the phrases; returns a warning per italic phrase that can't click. */
export function deckSceneDefaults(phrases: Phrase[], decks: SceneDeck[]): LintWarning[] {
  const warnings: LintWarning[] = [];
  if (decks.length === 0) return warnings;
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

    // a scene opened on a phrase is its paragraph's
    if ((scene as Scene | null)?.inline) scene = null;
    // an italic phrase that carries its own deck cue does what the cue says: it isn't another click
    const deckCued = new Set(
      actions.filter((a) => a.verb === "click" || a.verb === "step" || a.verb === "slide").map((a) => a.anchor),
    );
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
      } else if (a.verb === "click" || a.verb === "step") {
        // a written click or step moves the scene's place: italic clicks after it count on from there
        events.push({
          t: base,
          order: 1,
          run: () => {
            const sc = scene;
            if (!sc || (a.deck !== undefined && a.deck !== sc.deck.name)) return;
            if (a.verb === "click") sc.click += (a.count as number | undefined) ?? 1;
            else {
              const slide = sc.slide;
              const k = sc.deck.index.steps[slide - 1]?.indexOf(a.stepName as string) ?? -1;
              if (k >= 0) sc.click = k;
            }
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
            scene = {
              deck,
              slide,
              click,
              max: exit && steps?.includes(exit) ? steps.indexOf(exit) - 1 : last,
              exit,
              inline,
            };
          },
        });
      }
    }
    for (const anchor of p.anchors) {
      events.push({
        t: anchor.startMs,
        order: 2,
        run: () => {
          if (anchor.marker !== "italic" || deckCued.has(anchor.index)) return;
          if (!scene || scene.click >= scene.max) {
            warnings.push({
              rule: "italic-no-click",
              message:
                `_${anchor.word}_ at ${clock(anchor.startMs)} clicks nothing: ` +
                (scene
                  ? `its slide has no click left (give the slide more \`clicks:\`, or unmark the word)`
                  : `it is in no deck scene (a \`> slide\` above it, or a \`slide\` cue earlier in its paragraph, opens one)`),
              startMs: anchor.startMs,
            });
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
  return warnings;
}

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;
