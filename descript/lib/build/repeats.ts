/**
 * repeats.ts — what to say of the lines whose place the draft does not settle, for a `{@t}` to choose.
 *
 * Two kinds, both told by choose-places.ts and read off the outcomes here:
 *
 * - A guess: said in several places, with no line around it near one.
 * - Said again: people who read a script aloud say a line, then say it again at once, and the last of the
 *   run is the good one. The last plays, and the line is named, for the build and the check to say and for
 *   `descript pins` to pin (lib/episode/pin-repeats.ts).
 *
 * In: the draft's speech segments and their outcomes. Out: those lines, and text. Changes nothing.
 */

import { advice, EPISODE } from "../command-line.js";
import { UNLABELLED, type ScriptSegment } from "../script.js";
import { formatTimeHundredths } from "../utils.js";
import { RETAKE_SECONDS } from "./choose-places.js";
import type { LineOutcome, Outcomes } from "./line-outcome.js";

/** Where a take is: s. */
export interface Span { start: number; end: number }

export interface Repeat {
  seg: ScriptSegment;
  /** The run, first to last: the last plays. */
  takes: readonly Span[];
}

/** The lines with no `{@t}` that are said again, the lines around not saying which take. */
export const repeatedLines = (lines: readonly ScriptSegment[], outcomes: Outcomes): Repeat[] =>
  lines.flatMap((seg) => {
    const o = outcomes.get(seg);
    return o?.kind === "placed" && o.takes ? [{ seg, takes: o.takes }] : [];
  });

/** The lines whose place is a weak answer, each in one list. */
export function weakLines(lines: readonly ScriptSegment[], outcomes: Outcomes): { repeats: Repeat[]; guesses: string[] } {
  return { repeats: repeatedLines(lines, outcomes), guesses: guessLines(lines, outcomes) };
}

const clip = (text: string): string => (text.length > 90 ? `${text.slice(0, 90)}…` : text);

/** Where the takes are, for a person: `23:23.90, 23:30.17`. */
export const takeTimes = (takes: readonly Span[]): string => takes.map((t) => formatTimeHundredths(t.start)).join(", ");

/** The list at the end of a build, one line each. Empty when nothing is said again. `episode`: what names it to `descript pins`. */
export function repeatLines(repeats: readonly Repeat[], episode = EPISODE): string[] {
  if (repeats.length === 0) return [];
  return [
    `${repeats.length} line(s) said again within ${RETAKE_SECONDS} s, with no {@t}, and the lines around do not say which take: the last plays. ${advice("pins", episode)} pins each to it, ${advice("pin", "<draft>", { more: ["<line>", "<time>"] })} one to another`,
    ...repeats.map(({ seg, takes }) => `  ${seg.speaker ?? UNLABELLED}: "${clip(seg.text)}" — said at ${takeTimes(takes)}`),
  ];
}

export function printRepeats(repeats: readonly Repeat[], episode?: string): void {
  const lines = repeatLines(repeats, episode);
  if (lines.length) console.log("\n" + lines.join("\n"));
}

/** A line in one of its places, with no line around it that says which. */
export interface Guess {
  /** s: the place it has, and the others */
  at: number;
  others: number[];
}
export function guessOf(o: LineOutcome | undefined): Guess | undefined {
  if (o?.kind !== "placed" || !o.guess) return undefined;
  const at = o.found.startTime as number;
  return { at, others: o.guess.filter((t) => t !== at) };
}

/** Of the other places, how many are written out. */
const NAMED = 8;
/** What every command says of a guess, after the line's name and words. */
export const describeGuess = ({ at, others }: Guess): string =>
  `is played from ${formatTimeHundredths(at)}, one of ${others.length + 1} places that say it, with no line around it and no {@t} near enough to tell which (also at ${others.slice(0, NAMED).map(formatTimeHundredths).join(", ")}${others.length > NAMED ? ", …" : ""}). A {@t} chooses another`;

/** The list at the end of a build. Empty when nothing was guessed. */
export function guessLines(lines: readonly ScriptSegment[], outcomes: Outcomes): string[] {
  const out = lines.flatMap((seg) => {
    const g = guessOf(outcomes.get(seg));
    return g ? [`  ${seg.speaker ?? UNLABELLED}: "${clip(seg.text)}" ${describeGuess(g)}`] : [];
  });
  return out.length ? [`${out.length} line(s) with no place near the lines around them:`, ...out] : [];
}
