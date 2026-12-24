/**
 * lib/episode/pin-repeats.ts — a `{@t}` on each line of a draft that is said again right after itself.
 *
 * The matcher takes the place closest to the lines around; whoever records a script means the last of a run of
 * retakes (lib/build/repeats.ts finds the runs). The choice is written into the draft, where it can be
 * read and changed. A `{@t}` that names no place any more, because the line was recorded again, is
 * chosen anew by the same rule.
 *
 * Pure: a tape and a draft in, a draft out. A second run changes nothing.
 */

import { draftLines, setAnchor, type DraftLine, type Take } from "../build/draft-lines.js";
import { guessOf } from "../build/near-lines.js";
import { repeatedLines } from "../build/repeats.js";
import { whyUnplaced } from "../build/unplaced.js";
import { mustGet } from "../maps.js";
import { placeOnTape } from "./takes.js";
import type { Tape } from "./tape.js";

export interface RepeatPin {
  /** 1-based line of the draft */
  line: number;
  text: string;
  /** the run, first to last: the pin names the last */
  takes: Take[];
  /** no line around it is near the run, so it plays the last already */
  guess?: true;
}
/** A line whose `{@t}` was near no place that says it. */
export interface StalePin {
  line: number;
  text: string;
  was: number;
  /** where the line is now: the `{@t}` it got (seconds), or none needed; or why it could not be placed, its `{@t}` left as it was */
  now: { pin: number } | { at: number } | { why: string };
}
export interface RepeatPins {
  draft: string;
  pins: RepeatPin[];
  stale: StalePin[];
}

/** The lines with no `{@t}` that are said again and are no guess (`Meant.guessed`, said apart), by their line in the draft. */
export async function unpinnedRepeats(tape: Tape, draft: string): Promise<RepeatPin[]> {
  return (await read(tape, draft)).repeats.filter((r) => !r.guess);
}

async function read(tape: Tape, draft: string) {
  const { model, speech, outcomes, words } = await placeOnTape(tape, draft);
  const lines = draftLines(draft).map((l) => ({ ...l, outcome: outcomes.get(model.segments[l.segIdx[0]]) }));
  const of = new Map(lines.map((l) => [model.segments[l.segIdx[0]], l]));
  const repeats = repeatedLines(speech, outcomes, words).map(({ seg, takes }): RepeatPin => {
    const { first, text } = mustGet(of, seg, "line");
    return { line: first, text, takes, ...(guessOf(outcomes.get(seg)) ? { guess: true } : {}) };
  });
  return { lines, repeats };
}

export async function pinRepeats(tape: Tape, given: string): Promise<RepeatPins> {
  let draft = given;
  const pins: RepeatPin[] = [], stale: StalePin[] = [];
  const seen = new Set<number>(); // stale lines asked about
  // a pin moves what the lines after it mean, so one at a time, from the top; it adds no line, so numbers stay
  for (;;) {
    const { lines, repeats } = await read(tape, draft);
    const lost = lines.find((l) => l.anchor !== undefined && !seen.has(l.first) && l.outcome?.kind !== "dropped-nested" && l.outcome?.route && !(l.outcome.kind === "placed" && l.outcome.path === "time-anchor"));
    const again = repeats.at(0);
    if (lost && (!again || lost.first < again.line)) {
      seen.add(lost.first);
      const now = await chooseAnew(tape, draft, lost);
      if (!("why" in now)) draft = setAnchor(draft, lost, "pin" in now ? now.pin : null);
      stale.push({ line: lost.first, text: lost.text, was: lost.anchor ?? NaN, now });
    } else if (again) {
      draft = setAnchor(draft, lineOf(draft, again.line), again.takes[again.takes.length - 1].start);
      pins.push(again);
    } else return { draft, pins, stale };
  }
}

const lineOf = (draft: string, first: number): DraftLine => mustGet(new Map(draftLines(draft).map((l) => [l.first, l])), first, "line");

/** Where a line goes without its `{@t}`: the last of a run, else the place it is given. */
async function chooseAnew(tape: Tape, draft: string, line: DraftLine): Promise<StalePin["now"]> {
  const { lines, repeats } = await read(tape, setAnchor(draft, line, null));
  const run = repeats.find((r) => r.line === line.first);
  if (run) return { pin: run.takes[run.takes.length - 1].start };
  const outcome = lines.find((l) => l.first === line.first)?.outcome;
  // no line around it says which: its `{@t}` stays, and with it the warning, for a person to choose
  const guess = guessOf(outcome);
  if (guess) return { why: whyUnplaced({ kind: "ambiguous", at: [guess.at, ...guess.others].sort((a, b) => a - b) }) };
  if (outcome?.kind === "placed") return { at: outcome.match.startTime };
  return { why: outcome?.kind === "unplaced" ? whyUnplaced(outcome.why) : "not placed" };
}
