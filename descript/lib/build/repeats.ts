/**
 * repeats.ts — the draft lines whose words are said again shortly after the place they were given.
 *
 * People who read a script aloud say a line, then say it again at once, and the last of the run is
 * the good one. The matcher does not guess that: a line with no `{@t}` goes to the place closest to the
 * lines around it (near-lines.ts). In a run of takes that is a weak answer when the line before runs
 * into the first and the last runs into the line after, or when neither line is beside any of them
 * (`RUN_ON_SECONDS`). This finds those lines, for the build and the check to name, and for `descript pins` to pin
 * (lib/episode/pin-repeats.ts). A line that only one of them is beside, or both at the same take, is not listed.
 *
 * In: the draft's speech segments, their outcomes, the routes' words. Out: each such line with the
 * run. Changes nothing.
 */

import { UNLABELLED, type ScriptSegment } from "../script.js";
import { matchEnd, type SpeakerRoute } from "../types.js";
import { formatTimeHundredths } from "../utils.js";
import { findTakes, type Take } from "./draft-lines.js";
import { matchText } from "./draft-model.js";
import { matchOf, routeOf, type Outcomes } from "./line-outcome.js";
import { NEXT_LINE_WINDOW_SECONDS } from "./match-quote.js";
import type { RouteWords } from "./route-words.js";
import { closestTo, guessLines, guessOf, neighbourOf, REPEAT_MIN_WORDS, REPEAT_WINDOW_SECONDS, wordCount } from "./near-lines.js";

/** s — a take this near a line around it was said with that line. */
export const RUN_ON_SECONDS = 6;

const EPS = 0.05;

export interface Repeat {
  seg: ScriptSegment;
  /** The run: the take the line has (the first of them, for a guess), and each one after it. */
  takes: Take[];
}

type Span = { start: number; end: number };
const overlap = (a: Span, b: Span): boolean => a.start < b.end - EPS && a.end > b.start + EPS;

/**
 * The lines with no `{@t}` that are said again. Only a line's first piece is asked: a `{@t}` names no
 * other. A run stops before a take that another line of the same speaker has: the draft says both.
 * A guess (near-lines.ts) counts when all its places are one run; it plays the last already.
 */
export function repeatedLines(lines: readonly ScriptSegment[], outcomes: Outcomes, words: RouteWords): Repeat[] {
  const placed = lines.flatMap((seg) => {
    const o = outcomes.get(seg), m = matchOf(o), route = routeOf(o);
    return m && route ? [{ seg, route, start: m.startTime as number, end: matchEnd(m) as number }] : [];
  });
  /** The takes of `text` that start after `from`, by `to`. */
  const takesIn = (text: string, route: SpeakerRoute, from: number, to: number): Take[] => {
    const said = words.of(route).filter((w) => w.startTime >= from - 1e-3 && w.startTime < to);
    return findTakes(text, said, words.occupied(route));
  };
  /** Whether the lines around line `i` name one take: one of them does, or both the same. */
  const told = (i: number, takes: readonly Take[], route: SpeakerRoute): boolean => {
    const [prev, next] = ([-1, 1] as const).map((step) => neighbourOf(lines, outcomes, i, step));
    const { before, after } = closestTo(takes, (t) => t, prev === "open" ? undefined : prev, next === "open" ? undefined : next, route.speakerId);
    const named = new Set([before, after].flatMap((n) => (n && n.s <= RUN_ON_SECONDS ? [n.place] : [])));
    return named.size === 1;
  };
  return lines.flatMap((seg, i): Repeat[] => {
    const o = outcomes.get(seg);
    const text = matchText(seg);
    if (seg.anchor !== undefined || lines[i - 1]?.continuesAsParagraph || wordCount(text) < REPEAT_MIN_WORDS) return [];
    const at = placed.find((p) => p.seg === seg);
    if (!at || o?.kind !== "placed") return [];
    if (o.guess) {
      const takes = takesIn(text, o.route, Math.min(...o.guess), Math.max(...o.guess) + NEXT_LINE_WINDOW_SECONDS);
      const oneRun = takes.length > 1 && takes.every((t, k) => k === 0 || t.start - takes[k - 1].end <= REPEAT_WINDOW_SECONDS);
      return oneRun ? [{ seg, takes }] : [];
    }
    const { route } = at;
    const others = placed.filter((p) => p.seg !== seg && p.route.mediaRefId === route.mediaRefId && p.route.speakerId === route.speakerId);
    const takes: Take[] = [{ start: at.start, end: at.end, confidence: matchOf(o)?.confidence ?? 1 }];
    for (;;) {
      const { start, end } = takes[takes.length - 1];
      const by = end + REPEAT_WINDOW_SECONDS;
      const next = takesIn(text, route, end, by + 2 * (end - start) + REPEAT_WINDOW_SECONDS).find((t) => t.start <= by);
      if (!next || others.some((p) => overlap(p, next))) break;
      takes.push(next);
    }
    return takes.length > 1 && !told(i, takes, route) ? [{ seg, takes }] : [];
  });
}

/** The lines whose place is a weak answer, each in one list: a guess, or said again with the takes not told apart. */
export function weakLines(lines: readonly ScriptSegment[], outcomes: Outcomes, words: RouteWords): { repeats: Repeat[]; guesses: string[] } {
  return { repeats: repeatedLines(lines, outcomes, words).filter((r) => !guessOf(outcomes.get(r.seg))), guesses: guessLines(lines, outcomes) };
}

/** Where the takes are, for a person: `23:23.90, 23:30.17`. */
export const takeTimes = (takes: readonly Take[]): string => takes.map((t) => formatTimeHundredths(t.start)).join(", ");

/** The list at the end of a build, one line each. Empty when nothing is said again. `episode`: what names it to `descript pins`. */
export function repeatLines(repeats: readonly Repeat[], episode = "<episode>"): string[] {
  if (repeats.length === 0) return [];
  return [
    `${repeats.length} line(s) said again within ${REPEAT_WINDOW_SECONDS} s, with no {@t}, and the lines around do not say which take: the closest plays. \`descript pins ${episode}\` pins each to its last take, \`descript pin <draft> <line> <time>\` one to another`,
    ...repeats.map(({ seg, takes }) => `  ${seg.speaker ?? UNLABELLED}: "${seg.text.length > 90 ? `${seg.text.slice(0, 90)}…` : seg.text}" — said at ${takeTimes(takes)}`),
  ];
}

export function printRepeats(repeats: readonly Repeat[], episode?: string): void {
  const lines = repeatLines(repeats, episode);
  if (lines.length) console.log("\n" + lines.join("\n"));
}
