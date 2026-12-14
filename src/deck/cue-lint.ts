// Deck cues that collapse: two cues of one deck that fire closer together than a click can be seen. The first one's
// build is on screen for a frame or two before the second replaces it, which reads as a flicker, not a build. It
// comes from authoring, most often a written numbered cue landing on the word next to a bold auto-click (`**run**
// **more**` with `[3]: click` meant for a later word). Cues on the very same instant are left alone: those fold into
// one state on purpose (deckClicks), and so is a click right after its own slide arrives (it builds during the slide's
// transition in).
import type { LintWarning } from "../planner/lint";
import type { FlatAction, Token } from "../types/timeline";
import { deckCues, stateLabel, type DeckIndex } from "./materialize";

/** Two cues closer than this collapse: at 30 fps the first state shows for four frames or fewer. */
export const COLLAPSE_MS = 150;

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}`;

/** The spoken word a cue's anchor starts on, if the timeline has it. */
function wordAt(tokens: Token[] | undefined, ms: number): string | undefined {
  if (!tokens?.length) return undefined;
  let best: Token | undefined;
  for (const t of tokens) if (!best || Math.abs(t.startMs - ms) < Math.abs(best.startMs - ms)) best = t;
  return best && Math.abs(best.startMs - ms) < 50 ? best.text : undefined;
}

/**
 * The deck cues that fire within COLLAPSE_MS of the cue before them (after pad and the settle before a cut), per
 * deck. `index`: each deck's slide and step names, for the labels and for cues that name slides.
 */
export function collapsedDeckCues(
  actions: FlatAction[],
  deckNames: string[],
  index: (deck: string) => DeckIndex | undefined,
  o: { tokens?: Token[]; fps?: number } = {},
): LintWarning[] {
  const fps = o.fps ?? 30;
  const out: LintWarning[] = [];
  for (const deck of deckNames) {
    const ix = index(deck);
    const cues = deckCues(actions, deck, deckNames, ix);
    for (let i = 1; i < cues.length; i++) {
      const a = cues[i - 1];
      const b = cues[i];
      const gap = b.atMs - a.atMs;
      if (gap <= 0 || gap >= COLLAPSE_MS) continue;
      // a click just after its slide arrives builds while the slide is still coming in: that state is the
      // transition's, not a build anyone was meant to see
      if (a.action.verb === "slide" && b.slide === a.slide) continue;
      const frames = Math.max(1, Math.round((gap / 1000) * fps));
      const on = (c: typeof a) => {
        const w = wordAt(o.tokens, c.action.startMs);
        return w ? `"${w}"` : clock(c.action.startMs);
      };
      out.push({
        rule: "deck-cue-collapsed",
        message:
          `deck ${deck}: ${stateLabel(ix, a.slide, a.click)} on ${on(a)} and ${stateLabel(ix, b.slide, b.click)} on ` +
          `${on(b)} fire ${(gap / 1000).toFixed(2)} s apart (${clock(a.atMs)}): the first shows for ${frames} ` +
          `frame${frames === 1 ? "" : "s"}. Put them on one anchor, or move the second to the word it is for.`,
        startMs: a.atMs,
        endMs: b.atMs,
      });
    }
  }
  return out;
}

/**
 * Slides whose `steps:` run past their `clicks:` (frontmatter), per deck: Slidev stops at `clicks:`, so the later
 * steps never show, and a script that steps to one fails only at the deck render, after the build. Named here at
 * compile (before the capture) and by `motion lint`, with where the script reaches past the last click.
 */
export function deckStepsPastClicks(
  actions: FlatAction[],
  deckNames: string[],
  index: (deck: string) => DeckIndex | undefined,
): LintWarning[] {
  const out: LintWarning[] = [];
  for (const deck of deckNames) {
    const ix = index(deck);
    if (!ix) continue;
    const cues = deckCues(actions, deck, deckNames, ix);
    ix.steps.forEach((steps, i) => {
      const clicks = ix.clicks[i];
      const slide = i + 1;
      if (!steps || clicks === undefined || steps.length - 1 <= clicks) return;
      const name = Object.keys(ix.names).find((n) => ix.names[n] === slide) ?? String(slide);
      const past = cues.find((c) => c.slide === slide && c.click > clicks);
      const shown = cues.find((c) => c.slide === slide);
      out.push({
        rule: "deck-steps-past-clicks",
        message:
          `deck ${deck}: slide ${name} has ${steps.length} steps (${steps[0]} … ${steps[steps.length - 1]}) but ` +
          `clicks: ${clicks}, so its steps past ${steps[clicks]} never show` +
          (past
            ? `; the script reaches ${steps[past.click] ?? past.click} (click ${past.click}) at ${clock(past.atMs)}`
            : "") +
          `. A slide's steps are clicks 0 to ${steps.length - 1}: give it clicks: ${steps.length - 1}.`,
        startMs: past?.atMs ?? shown?.atMs ?? 0,
        endMs: past?.atMs ?? shown?.atMs ?? 0,
      });
    });
  }
  return out;
}
