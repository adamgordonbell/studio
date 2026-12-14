// The unused-anchor check: a `**bold**` phrase that no cue uses. Bold only marks a time (an `_italic_` phrase is the
// one that clicks a deck), so a bold phrase with no cue does nothing beyond the caption underline. Compile and
// `motion lint` both report it.
import type { ScriptAST } from "./ast";
import type { LintWarning } from "../planner/lint";
import { astRows, rowLayout } from "../tools/add-cue";

/**
 * One warning per bold phrase with no cue. `tokens` are the script's words in order (a timeline's tokens); when
 * they line up with the script's spoken words, each warning carries its word's time.
 */
export function unusedBoldAnchors(ast: ScriptAST, tokens: { startMs: number }[] = []): LintWarning[] {
  const rows = astRows(ast).map((row) => ({ row, layout: rowLayout(row) }));
  const words = rows.reduce((n, r) => n + r.layout.words.length, 0);
  const timed = words === tokens.length;
  const warnings: LintWarning[] = [];
  let first = 0;
  for (const { row, layout } of rows) {
    // a paragraph with `**word**[N]` numbers its anchors its own way: leave it be
    if (!layout.hasExplicitIndex) {
      const cued = new Set(row.cues.map((c) => c.anchor));
      for (const [i, a] of layout.anchors.entries()) {
        if (a.kind !== "bold" || cued.has(i + 1)) continue;
        const text = layout.words
          .slice(a.firstWord, a.lastWord + 1)
          .map((w) => w.text)
          .join(" ");
        const startMs = timed ? tokens[first + a.firstWord].startMs : 0;
        warnings.push({
          rule: "unused-anchor",
          message:
            `**${text}**${timed ? ` at ${clock(startMs)}` : ""} has no cue: bold only marks a time (and underlines ` +
            `the word in captions). Give it a cue, unbold it, or make it _italic_ to click a deck.`,
          startMs,
        });
      }
    }
    first += layout.words.length;
  }
  return warnings;
}

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;
