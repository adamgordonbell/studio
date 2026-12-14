// The deck scene rule before italic clicks, kept only for `motion migrate-clicks` (src/tools/migrate-clicks.ts),
// which compiles a script under it to learn which bold phrases clicked, and to hold the migrated script's clicks
// to the same times. Delete it once no project is pinned to a Studio that makes bold phrases click.
//
// The old rule: in a scene, any anchor (bold, italic or underline) with no cue of its own is the next click, until
// the slide runs out of clicks; a `[spoken|shown]` fix never clicks; a paragraph with a written click or step cue is
// left as written, and under a standalone `> slide` stops implied clicks for the rest of the scene.
import type { Phrase } from "../types/timeline";
import { DECK_PAD_MS } from "../verb-registry";
import { DECK_EXIT_MS, type SceneDeck } from "./scene-defaults";

type Rec = Record<string, unknown> & { verb: string; anchor: number | "^"; padStart?: number };

interface Scene {
  deck: SceneDeck;
  click: number;
  max: number;
  exit?: string;
  inline: boolean;
}

export function boldSceneDefaults(
  phrases: Phrase[],
  decks: SceneDeck[],
  /** each implied click: its paragraph (the phrase's `row`) and anchor */
  onImplied?: (row: number, anchor: number, word: string) => void,
): void {
  if (decks.length === 0) return;
  const deckOf = (name: unknown, pip: unknown) => decks.find((d) => d.name === name || d.name === pip);
  // the deck on screen (and since when), from the last `active`
  let shown: SceneDeck | undefined;
  let onsetMs = 0;
  let scene: Scene | null = null;

  for (const [pi, p] of phrases.entries()) {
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
          onImplied?.(p.row ?? pi, anchor.index, anchor.word);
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
