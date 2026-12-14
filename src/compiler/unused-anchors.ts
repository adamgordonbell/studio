// The unused-anchor check: a `**bold**` phrase that does nothing. Bold only marks a time (an `_italic_` phrase is the
// one that clicks a deck); with captions on it also underlines the word (caption emphasis, drawn in every caption
// style). So a bold phrase does nothing only when no cue uses it and captions are off where it is said. Compile and
// `motion lint` both report it: one warning per phrase, or one line for the script when there are many.
import type { ScriptAST } from "./ast";
import type { LintWarning } from "../planner/lint";
import { astRows, rowLayout } from "../tools/add-cue";

/** More unused bold phrases than this in a script are one summary warning */
export const UNUSED_ANCHOR_LIST_MAX = 5;

/**
 * Bold phrases that no cue uses, said where captions are off. `tokens` are the script's words in order (a
 * timeline's tokens); when they line up with the script's spoken words, each warning carries its word's time.
 */
export function unusedBoldAnchors(ast: ScriptAST, tokens: { startMs: number }[] = []): LintWarning[] {
  const words = astRows(ast).reduce((n, row) => n + rowLayout(row).words.length, 0);
  const timed = words === tokens.length;
  const found: { text: string; startMs: number }[] = [];
  // `> captions off|on` persists from where it is written (a line of its own, or a cue under a paragraph)
  let captions = true;
  const setCaptions = (raw: string) => (captions = !/^\s*off\b/.test(raw));
  let first = 0;
  for (const block of ast.blocks)
    for (const item of block.items) {
      if (item.type === "cue") {
        if (item.verb === "captions") setCaptions(item.rawArgs);
        continue;
      }
      const row = item;
      for (const c of row.cues) if (c.verb === "captions") setCaptions(c.rawArgs);
      const layout = rowLayout(row);
      // a paragraph with `**word**[N]` numbers its anchors its own way: leave it be
      if (!captions && !layout.hasExplicitIndex) {
        const cued = new Set(row.cues.map((c) => c.anchor));
        for (const [i, a] of layout.anchors.entries()) {
          if (a.kind !== "bold" || cued.has(i + 1)) continue;
          const text = layout.words
            .slice(a.firstWord, a.lastWord + 1)
            .map((w) => w.text)
            .join(" ");
          found.push({ text, startMs: timed ? tokens[first + a.firstWord].startMs : 0 });
        }
      }
      first += layout.words.length;
    }

  const at = (f: (typeof found)[number]) => `**${f.text}**${timed ? ` at ${clock(f.startMs)}` : ""}`;
  if (found.length > UNUSED_ANCHOR_LIST_MAX)
    return [
      {
        rule: "unused-anchor",
        message:
          `${found.length} bold phrases have no cue and are said with captions off, so they do nothing ` +
          `(first: ${found.slice(0, 3).map(at).join(", ")}). Give each a cue, unbold it, or make it _italic_ to click a deck.`,
        startMs: found[0].startMs,
      },
    ];
  return found.map((f) => ({
    rule: "unused-anchor",
    message: `${at(f)} has no cue and captions are off there, so it does nothing. Give it a cue, unbold it, or make it _italic_ to click a deck.`,
    startMs: f.startMs,
  }));
}

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;
