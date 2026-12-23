/**
 * rescue-fragment.ts — place a line the cascade found nothing for between its placed neighbours.
 *
 * A one-word "yeah" that opens a section has no line before it to look after, says nothing unique,
 * and is no query for an embedding. It is in the draft because it leads into the NEXT line, so it is
 * looked for in the run-up to that line; failing that, right after the line before ("Mm-hmm." after
 * the last line before a cut). This is the "anchor-bounded" cell of
 * docs/match-pipeline-design-axes.md, as a pass after the cascade, so it only touches lines that got
 * NOTHING from it.
 *
 * In: the draft's lines, their outcomes so far, the routes' words. Out: the outcomes with those
 * lines placed.
 */

import type { ScriptSegment } from "../script.js";
import { asAudioTime, asSpeakerAlignment, matchEnd, type MatchResult } from "../types.js";
import { formatTime } from "../utils.js";
import { matchText } from "./draft-model.js";
import { placedAt, type Outcomes } from "./line-outcome.js";
import { NEXT_LINE_FUZZY_THRESHOLD, passageToTimestamps } from "./match-quote.js";
import type { RouteWords } from "./route-words.js";

/** s — how far before the next placed line a fragment is looked for. */
const RESCUE_BACK_S = 15;
/** s — how far after the placed line before it. */
const RESCUE_FWD_S = 10;

export function rescueFragments(
  lines: readonly ScriptSegment[],
  before: Outcomes,
  words: RouteWords,
  say: (line: string) => void = console.log,
): Outcomes {
  const outcomes = new Map(before); // read as it fills: a fragment placed bounds the next one
  lines.forEach((seg, at) => {
    const outcome = outcomes.get(seg);
    if (outcome?.kind !== "unplaced" || !outcome.route) return;
    const { route } = outcome;
    // The nearest placed line either way, any speaker's, in this recording.
    const matchHere = (s: ScriptSegment): MatchResult | null => {
      const o = outcomes.get(s);
      return o?.kind === "placed" && o.route.mediaRefId === route.mediaRefId ? o.match : null;
    };
    const nearest = (from: number, step: 1 | -1): MatchResult | null => {
      for (let j = from; j >= 0 && j < lines.length; j += step) {
        const m = matchHere(lines[j]);
        if (m) return m;
      }
      return null;
    };
    const prev = nearest(at - 1, -1);
    const next = nearest(at + 1, 1);
    const prevEnd = prev ? matchEnd(prev) : undefined;
    const nextStart = next?.startTime;

    const tryWindow = (lo: number, hi: number, preferred: number) => {
      if (lo >= hi) return null;
      const slice = words.of(route).filter((w) => w.startTime >= lo && w.startTime < hi);
      if (slice.length === 0) return null;
      const r = passageToTimestamps(matchText(seg), asSpeakerAlignment(slice), asAudioTime(preferred));
      return r && r.confidence >= NEXT_LINE_FUZZY_THRESHOLD ? r : null;
    };
    let r = nextStart === undefined ? null : tryWindow(Math.max(prevEnd ?? 0, nextStart - RESCUE_BACK_S), nextStart, nextStart);
    let how = "anchor-bounded";
    if (!r && prevEnd !== undefined) {
      r = tryWindow(prevEnd, Math.min(nextStart ?? Infinity, prevEnd + RESCUE_FWD_S), prevEnd);
      how = "anchor-bounded, after previous line";
    }
    if (!r) return;
    outcomes.set(seg, placedAt(r, "anchor-rescue", route));
    say(
      `   [RESCUE] ${formatTime(r.startTime)}-${formatTime(r.endTime)} ${seg.speaker || "narrator"}: ` +
      `"${seg.text.substring(0, 60)}" (${how}, ${r.confidence.toFixed(3)})`,
    );
  });
  return outcomes;
}
