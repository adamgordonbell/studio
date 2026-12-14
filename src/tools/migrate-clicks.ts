// migrate-clicks: move a script from bold clicks to italic ones.
//
// Studio used to click a deck on every bold phrase in a scene that had no cue of its own. Now `**bold**` only marks
// a time and `_italic_` is the click (src/deck/scene-defaults.ts). This turns each bold phrase that clicked into an
// italic one, and proves the deck still clicks at the same times:
//   1. compile the script under the old rule (src/deck/scene-defaults-bold.ts), which reports each bold click;
//   2. swap those phrases' `**` for `_` (numbering is unchanged: italic phrases are numbered like bold ones);
//   3. compile the new text under the new rule;
//   4. every deck's states (slide, click) must come out the same, each within a frame of its old time.
// Both compiles are the real one (src/pipeline.ts compileDeckClicks), stopped once the deck clicks are known.
// It writes the script only with --write, and never when a check fails.
import { readFileSync, writeFileSync } from "node:fs";
import { resolveExample, UsageError } from "../commands/common";
import { parse } from "../compiler/parse";
import { normalizeWord } from "../compiler/sync";
import { unusedBoldAnchors } from "../compiler/unused-anchors";
import { FPS } from "../compositor/evaluate";
import type { DeckClick } from "../deck/materialize";
import { compileDeckClicks, type DeckClicksResult } from "../pipeline";
import { scriptFor } from "../project";
import { astRows, layoutRow, scanRows } from "./add-cue";

/** Two click times this close are the same click: one frame */
export const SAME_CLICK_MS = 1000 / FPS;

export class MigrateClicksError extends Error {}

/** A bold phrase that clicked: its paragraph (0-based, AST order), its `[n]`, and its words */
export interface BoldClick {
  row: number;
  anchor: number;
  word: string;
}

/** Compile a script's text as far as its deck clicks, under the old (bold) or new (italic) rule */
export type ClickCompiler = (
  script: string,
  rule:
    | { sceneRule: "italic" }
    | { sceneRule: "bold"; onBoldClick: (row: number, anchor: number, word: string) => void },
) => DeckClicksResult;

export interface Converted {
  /** 1-based line of the phrase's first word */
  line: number;
  /** the phrase */
  word: string;
}

/** The script with each bold phrase in `clicks` made italic. Throws where a phrase can't be. */
export function boldClicksToItalic(script: string, clicks: BoldClick[]): { script: string; converted: Converted[] } {
  const rows = astRows(parse(script));
  const lines = script.split("\n");
  const rowLines = scanRows(lines);
  if (rowLines.length !== rows.length)
    throw new MigrateClicksError(`found ${rowLines.length} paragraphs in the text but the parser sees ${rows.length}`);
  const textOf = (r: number) => lines.slice(rowLines[r].textStart, rowLines[r].textEnd + 1).join("\n");

  const byRow = new Map<number, BoldClick[]>();
  for (const c of clicks) byRow.set(c.row, [...(byRow.get(c.row) ?? []), c]);
  const converted: Converted[] = [];
  // bottom-up, so earlier line numbers hold (a paragraph keeps its line count: only markers change)
  for (const r of [...byRow.keys()].sort((a, b) => b - a)) {
    const rl = rowLines[r];
    let text = textOf(r);
    const layout = layoutRow(rows[r], text);
    const where = `line ${rl.textStart + 1}`;
    if (layout.hasExplicitIndex)
      throw new MigrateClicksError(
        `${where}: the paragraph numbers its anchors itself (**word**[N]); migrate it by hand`,
      );
    const marks = byRow.get(r)!.map((c) => {
      const a = layout.anchors[c.anchor - 1] as (typeof layout.anchors)[number] | undefined;
      if (!a)
        throw new MigrateClicksError(`${where}: the compile clicked on [${c.anchor}] "${c.word}", not in the text`);
      const first = layout.words[a.firstWord].text;
      // a range anchor's word is its whole phrase ("the logs"): its first word is the one to match
      if (a.kind !== "bold" || normalizeWord(first) !== normalizeWord(c.word.split(/\s+/)[0]))
        throw new MigrateClicksError(
          `${where}: the compile clicked on [${c.anchor}] "${c.word}", but that anchor is the ${a.kind} "${first}"`,
        );
      return { a, c };
    });
    for (const { a } of [...marks].sort((x, y) => y.a.markerStart - x.a.markerStart)) {
      const close = a.markerEnd - 2;
      text = text.slice(0, a.markerStart) + "_" + text.slice(a.markerStart + 2, close) + "_" + text.slice(a.markerEnd);
    }
    // the paragraph parsed again must number the same anchors, now italic
    const again = layoutRow(astRows(parse(`VIDEO x.mp4\n\n${text}\n`))[0], text);
    for (const { a, c } of marks) {
      const b = again.anchors[c.anchor - 1] as (typeof again.anchors)[number] | undefined;
      if (b?.kind !== "italic" || b.firstWord !== a.firstWord || b.lastWord !== a.lastWord)
        throw new MigrateClicksError(`${where}: _${c.word}_ doesn't read back as the same italic phrase: ${text}`);
    }
    lines.splice(rl.textStart, rl.textEnd - rl.textStart + 1, ...text.split("\n"));
    for (const { a, c } of marks) {
      const lineInRow = textOf(r).slice(0, a.markerStart).split("\n").length - 1;
      converted.push({ line: rl.textStart + 1 + lineInRow, word: c.word });
    }
  }
  converted.sort((x, y) => x.line - y.line);
  return { script: lines.join("\n"), converted };
}

/** How two compiles' deck clicks differ: empty when every state matches within a frame */
export function clickDiffs(before: DeckClicksResult, after: DeckClicksResult): string[] {
  const out: string[] = [];
  const at = (c: DeckClick) => `${c.slide}:${c.click} at ${(c.atMs / 1000).toFixed(3)}s`;
  for (const deck of new Set([...Object.keys(before.deckClicks), ...Object.keys(after.deckClicks)])) {
    const b = before.deckClicks[deck] ?? [];
    const a = after.deckClicks[deck] ?? [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = b[i] as DeckClick | undefined;
      const y = a[i] as DeckClick | undefined;
      if (x && y) {
        if (x.slide === y.slide && x.click === y.click && Math.abs(x.atMs - y.atMs) <= SAME_CLICK_MS) continue;
      }
      out.push(`deck ${deck}, state ${i + 1}: was ${x ? at(x) : "nothing"}, now ${y ? at(y) : "nothing"}`);
      if (out.length >= 10) return [...out, "…"];
    }
  }
  return out;
}

export interface MigrateResult {
  script: string;
  converted: Converted[];
  /** Each deck's states, from the old compile */
  states: Record<string, number>;
  /** Where the new compile's clicks differ (empty: the same) */
  diffs: string[];
  /** Bold phrases with no cue left in the new script: they did nothing before either */
  unusedBold: number;
}

export function migrateClicks(script: string, compileClicks: ClickCompiler): MigrateResult {
  const clicks: BoldClick[] = [];
  const before = compileClicks(script, {
    sceneRule: "bold",
    onBoldClick: (row, anchor, word) => clicks.push({ row, anchor, word }),
  });
  const { script: next, converted } = boldClicksToItalic(script, clicks);
  const after = compileClicks(next, { sceneRule: "italic" });
  return {
    script: next,
    converted,
    states: Object.fromEntries(Object.entries(before.deckClicks).map(([d, c]) => [d, c.length])),
    diffs: clickDiffs(before, after),
    unusedBold: unusedBoldAnchors(parse(next)).length,
  };
}

/** motion migrate-clicks <project[/script]> [--write] */
export function cmdMigrateClicks(args: string[]): void {
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) throw new UsageError();
  const write = args.includes("--write");
  const scriptPath = scriptFor(resolveExample(target));
  const script = readFileSync(scriptPath, "utf-8");
  const quiet = console.log;
  console.log = () => undefined; // the compile's progress lines
  let result: MigrateResult;
  try {
    result = migrateClicks(script, (text, rule) => compileDeckClicks(scriptPath, text, rule));
  } catch (err) {
    console.log = quiet;
    if (err instanceof MigrateClicksError) {
      console.error(`✗ ${scriptPath}: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  console.log = quiet;

  const { converted, diffs, states } = result;
  console.log(scriptPath);
  console.log(
    `  ${converted.length} bold phrase(s) clicked the deck: ${converted.length ? "each becomes italic" : "nothing to change"}`,
  );
  for (const c of converted) console.log(`    line ${c.line}: **${c.word}** → _${c.word}_`);
  const decks = Object.entries(states).map(([d, n]) => `${d} (${n} states)`);
  if (diffs.length) {
    console.error(`✗ the deck clicks would move; not writing:`);
    for (const d of diffs) console.error(`    ${d}`);
    process.exit(1);
  }
  console.log(`  ✓ deck clicks identical before and after, within a frame: ${decks.join(", ") || "no deck"}`);
  if (result.unusedBold)
    console.log(`  ${result.unusedBold} bold phrase(s) have no cue: they click nothing, now as before (unused-anchor)`);
  if (converted.length === 0) return;
  if (!write) {
    console.log(`  dry run: \`just motion migrate-clicks ${target} --write\` saves it`);
    return;
  }
  writeFileSync(scriptPath, result.script);
  console.log(`  → wrote ${scriptPath}`);
}
