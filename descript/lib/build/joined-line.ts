/**
 * joined-line.ts — a draft line that runs two stretches of tape together with no `...` between.
 *
 * Its words are all on the tape, but not in one run, so nothing places it, and nothing should: a
 * match over both would play whatever is between them. With `...` at the join, each piece is a line
 * of its own to the matcher. This finds the join, so the build can say where the `...` goes.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, Passage } from "../types.js";
import { matchEnd } from "../types.js";
import type { ScriptSegment } from "../script.js";
import { splitHyphens } from "../word-key.js";
import { matchText } from "./draft-model.js";
import { judgedUnsaid, type Outcomes } from "./line-outcome.js";
import type { RouteWords } from "./route-words.js";
import { NEAR_SECONDS } from "./choose-places.js";
import { hasInternalGap, keysOf, normalizeWord, type GapOccupancy } from "./match-quote.js";
import { PLACE_MIN_WORDS } from "./near-verbatim.js";

/** Fewer words than this are on the tape by chance as often as not. */
export const MIN_STRETCH_WORDS = 3;
/** A line cut into more than this many is a paraphrase, not a join. */
export const MAX_STRETCHES = 4;

export interface Stretch extends Passage {
  /** The draft words said in this stretch. */
  text: string;
}

/**
 * The fewest stretches of tape that say all the line's words in order, the first as long as it can
 * be; null when there are no such stretches, or one is enough. A stretch said more than once is
 * given where it is first said after the stretch before it (the first one: after `from`).
 *
 * A stretch too short to say where it is (under `PLACE_MIN_WORDS`) counts only within
 * `NEAR_SECONDS` of its neighbours: "um, on the" from another conversation is a misheard word in a line
 * said in one go, and `...` around it would not help.
 */
export function joinedStretches(
  text: string,
  words: readonly AlignmentWord<RefT>[],
  from = 0,
  gapOccupied?: GapOccupancy,
): Stretch[] | null {
  const draft = text.split(/\s+/).map((word) => ({ word, key: normalizeWord(word) })).filter((w) => w.key);
  const n = draft.length;
  if (n < 2 * MIN_STRETCH_WORDS) return null;

  const said = keysOf(words).map((key, at) => ({ key, at })).filter((w) => w.key);
  const starts = new Map<string, number[]>();
  said.forEach((w, i) => {
    const at = starts.get(w.key);
    if (at) at.push(i);
    else starts.set(w.key, [i]);
  });
  /** How many draft words from `d` on are said in one run from tape word `s` on. */
  const runLength = (d: number, s: number): number => {
    let k = 0;
    while (d + k < n && said[s + k]?.key === draft[d + k].key) {
      if (k > 0 && hasInternalGap(words, said[s + k - 1].at, said[s + k].at, gapOccupied)) break;
      k++;
    }
    return k;
  };

  // From the end of the line back: the fewest stretches for the words from `d` on, and the length of the first.
  const best: { count: number; length: number }[] = Array.from({ length: n + 1 }, () => ({ count: Infinity, length: 0 }));
  best[n].count = 0;
  for (let d = n - MIN_STRETCH_WORDS; d >= 0; d--) {
    const longest = Math.max(0, ...(starts.get(draft[d].key) ?? []).map((s) => runLength(d, s)));
    for (let length = longest; length >= MIN_STRETCH_WORDS; length--) {
      const count = 1 + best[d + length].count;
      if (count < best[d].count) best[d] = { count, length };
    }
  }
  if (best[0].count < 2 || best[0].count > MAX_STRETCHES) return null;

  const out: Stretch[] = [];
  for (let d = 0, after = from; d < n; d += best[d].length) {
    const { length } = best[d];
    const at = (starts.get(draft[d].key) ?? []).filter((s) => runLength(d, s) >= length);
    const s = at.find((i) => words[said[i].at].startTime >= after - 1e-3) ?? at[0];
    const last = words[said[s + length - 1].at];
    out.push({
      text: draft.slice(d, d + length).map((w) => w.word).join(" "),
      startTime: words[said[s].at].startTime,
      endTime: last.endTime,
    });
    after = last.endTime;
  }
  const short = (s: Stretch) => s.text.split(" ").length < PLACE_MIN_WORDS;
  const near = (a: Stretch, b: Stretch) => b.startTime >= a.startTime && b.startTime - a.endTime <= NEAR_SECONDS;
  return out.every((s, i) => i === 0 || near(out[i - 1], s) || !(short(out[i - 1]) || short(s))) ? out : null;
}

/**
 * Say so of every line nothing placed whose words are on the tape in separate stretches: it stays
 * unplaced, and the build's list says where each stretch is and where the `...` goes.
 */
export function explainJoinedLines(
  lines: readonly ScriptSegment[],
  outcomes: Outcomes,
  words: RouteWords,
): Outcomes {
  const out = new Map(outcomes);
  const lastEnd = new Map<string, number>(); // by recording
  for (const seg of lines) {
    const outcome = outcomes.get(seg);
    if (outcome?.kind === "placed") lastEnd.set(outcome.route.mediaRefId, matchEnd(outcome.match));
    if (outcome?.kind !== "unplaced" || !outcome.route) continue;
    const { why, route } = outcome;
    if (why.kind !== "not-found" && !judgedUnsaid(why)) continue;
    const stretches = joinedStretches(splitHyphens(matchText(seg)), words.of(route), lastEnd.get(route.mediaRefId), words.occupied(route));
    if (stretches) out.set(seg, { kind: "unplaced", why: { kind: "joined", stretches }, route });
  }
  return out;
}
