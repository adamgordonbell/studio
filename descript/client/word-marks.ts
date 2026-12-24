// client/word-marks.ts — what stands for each word of a lane, and what a hover on it says.
//
// In: one lane's words in time order, where each starts, and how wide its text is. Out: marks.
// Every word is in exactly one: as its text where that fits, else as a tick at its start, else,
// where ticks would touch, counted in a cell with the words beside it.
//
// Must not know: the canvas, the zoom, or the lane's place on the panel. Positions are canvas px.

import type { LaneWord, LaneWordState } from "../lib/fst/lane-words.js";
import { fmt } from "./util.js";

export type WordMark<W = LaneWord> =
  | { kind: "text"; x: number; w: number; word: W }
  | { kind: "tick"; x: number; w: number; word: W }
  | { kind: "many"; x: number; w: number; words: W[] };

/** Between two texts, and after each. */
const TEXT_GAP = 6, TEXT_PAD = 3;
/** A tick, and the room it needs to be told from the next. */
export const TICK_W = 6;
const TICK_ROOM = TICK_W + 2;
/** A cell with a count in it. */
export const CELL_W = 42;

/** `widthOf` null: no texts, the lane is too far out to read one. */
export function markWords<W>(words: readonly W[], xOf: (w: W) => number, widthOf: ((w: W) => number) | null): WordMark<W>[] {
  const marks: WordMark<W>[] = [];
  let textEnd = -Infinity, low = -1;   // `low`: the last tick or cell, in the row of its own
  for (const word of words) {
    const x = xOf(word);
    if (widthOf && x >= textEnd + TEXT_GAP) {
      const w = widthOf(word);
      marks.push({ kind: "text", x, w, word });
      textEnd = x + w + TEXT_PAD;
      continue;
    }
    const last = low < 0 ? null : marks[low];
    if (last?.kind === "many" && x < last.x + CELL_W) last.words.push(word);
    else if (last?.kind === "tick" && x < last.x + TICK_ROOM) marks[low] = { kind: "many", x: last.x, w: CELL_W, words: [last.word, word] };
    else low = marks.push({ kind: "tick", x, w: TICK_W, word }) - 1;
  }
  return marks;
}

/** The words a mark stands for. */
export const wordsOf = <W>(m: WordMark<W>): readonly W[] => (m.kind === "many" ? m.words : [m.word]);

/** A word's text on the lane. */
export const wordText = ({ w, state }: Pick<LaneWord, "w" | "state">): string => (state === "cut" ? "✂\uFE0E" + w : w);

/** What a state means, for the hover; `sign` is how it looks on the lane. */
function saysOf(state: LaneWordState): { sign: string; why: string } {
  switch (state) {
    case "silenced": return { sign: "✕", why: "under a silence: this track does not play it" };
    case "dominated": return { sign: "▯", why: "on this track, not in the sequence: another track was kept there" };
    case "cut": return { sign: "✂\uFE0E", why: "cut by a clip edge: part of it plays" };
    case "played": return { sign: "▮", why: "in the sequence" };
  }
}

/** How many words of one state a hover lists. */
const LISTED = 40;

/** What a hover on a mark says: its words, by what became of them. */
export function markHover(m: WordMark): string {
  if (m.kind !== "many") { const { sign, why } = saysOf(m.word.state); return `“${m.word.w}” ${fmt(m.word.t)}\n${sign} ${why}`; }
  const by = new Map<LaneWordState, string[]>((["silenced", "dominated", "cut", "played"] as const).map((s) => [s, []]));
  for (const { w, state } of m.words) by.get(state)?.push(w);
  const lines = [...by].filter(([, ws]) => ws.length > 0).map(([state, ws]) => {
    const { sign, why } = saysOf(state), more = ws.length - LISTED;
    return `${sign} ${ws.length} ${why}\n   ${ws.slice(0, LISTED).join(" ")}${more > 0 ? ` … and ${more} more (zoom in)` : ""}`;
  });
  return `${m.words.length} words, ${fmt(m.words[0].t)}–${fmt(m.words[m.words.length - 1].t)}\n` + lines.join("\n");
}
