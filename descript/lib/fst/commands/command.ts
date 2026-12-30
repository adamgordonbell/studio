/**
 * commands/command.ts — an edit as it was meant, so that it can be made on a newer document than the one the
 * person saw.
 *
 * Today's write (lib/fst/write-request.ts) says where in ONE version of the document: a clip's id, a time on
 * a sequence or a composition. A command says which recorded tape, in which composition or on which track.
 *
 *   owns    the types, which writes have a command, and when one command builds on another
 *   not     reading a write (capture.ts), finding its place (locate.ts), what order they go in (log.ts), or
 *           what becomes of two that disagree (conflict-rule.ts)
 *
 * Plain JSON, so it can be kept in the browser and sent.
 */
import { MIN_TRIM_DUR } from "../edits.js";
import type { WriteName } from "../write-request.js";
import { tapesMeet, type Band, type Tape } from "./tape.js";

export type CommandId = string;

/** A stretch one composition clip plays. */
export interface Run {
  /** what the clip cites: a sequence or a recording */
  ref: string;
  tape: Tape;
  /** the clip that played it: tells two that play the same tape apart, and nothing else */
  clip: string;
  /** it was the only place in the composition that played this tape */
  alone: boolean;
  /** all of the clip */
  whole: boolean;
}

export type Deed =
  /** take these out of the composition; they play one after the other */
  | { kind: "cut" | "delete-range"; comp: string; runs: Run[] }
  /** move a clip's edge in over a run, or out over tape beside it */
  | { kind: "trim"; comp: string; edge: "start" | "end"; way: "in"; run: Run }
  | { kind: "trim"; comp: string; edge: "start" | "end"; way: "out"; gives: Pick<Run, "ref" | "tape">; beside: Run }
  /** silence tape on one track, or let it be heard again */
  | { kind: "silence" | "restore"; track: string; bands: readonly Band[] }
  /** take back one command, whatever came after it */
  | { kind: "revert"; undoes: CommandId; of: Deed };

/** Who made it, and its number among theirs, from 1 with none left out: what shows that one was lost. */
export interface Made { page: string; n: number }
export interface Command extends Made {
  id: CommandId;
  /** the commands it builds on: it waits for them, and is not made if they were not */
  needs: CommandId[];
  does: Deed;
}
export const commandId = ({ page, n }: Made): CommandId => `${page}:${n}`;

/** Every write the server knows: the command it has, or why it has none and cannot be made on another
 *  document yet. A new write does not compile without an answer. */
export const COMMAND_OF = {
  cut: "cut",
  "delete-range": "delete-range",
  redact: "silence",
  "silence-range": "silence",
  restore: "restore",
  trim: "trim",
  revert: "revert",
  undo: { why: "it means the newest edit, which is another one on another document: revert the edit by name" },
  redo: { why: "it means the newest undo: revert the undo by name" },
  merge: { why: "it changes how clips are split and nothing that is heard" },
  "remove-taus": { why: "it names clips only by id" },
  absorb: { why: "it is two edits that must both be made or neither" },
  space: { why: "it is time of the composition's own, which is no recording's" },
  split: { why: "it changes how clips are split and nothing that is heard" },
  music: { why: "it is a layer over the composition, which is no recording's" },
  "remove-pool": { why: "which fillers it takes is worked out when it is made: the list would have to be fixed at the click" },
  "silence-fillers": { why: "it silences many places on several tracks in one write, and a silence is one track's" },
  spread: { why: "how much silence goes in where is worked out from the labels when it is made" },
  "resolve-slivers": { why: "which slivers it takes is worked out when it is made" },
  "trim-silence": { why: "which gaps it shortens is worked out from the sound when it is made" },
  "edit-comp": { why: "it names clips only by id, and is many edits that must all be made or none" },
  repair: { why: "it mends what one document has wrong" },
} as const satisfies Record<WriteName, Deed["kind"] | { why: string }>;

/** What a deed touches: tape, in one composition or on one track. */
function touched(d: Deed): { home: string; tape: Tape }[] {
  switch (d.kind) {
    case "cut":
    case "delete-range": return d.runs.map((r) => ({ home: d.comp, tape: r.tape }));
    case "trim": return (d.way === "in" ? [d.run.tape] : [d.gives.tape, d.beside.tape]).map((tape) => ({ home: d.comp, tape }));
    case "silence":
    case "restore": return [{ home: d.track, tape: { [d.track]: d.bands } }];
    case "revert": return touched(d.of);
  }
}

/** The deed, or for a revert what it takes back. */
const plain = (d: Deed): Exclude<Deed, { kind: "revert" }> => (d.kind === "revert" ? plain(d.of) : d);
/** Whether it took a clip away, so that the clips beside it met (or, taken back, no longer do). */
const tookAClip = (d: Exclude<Deed, { kind: "revert" }>): boolean => (d.kind === "cut" || d.kind === "delete-range") && d.runs.some((r) => r.whole);

/**
 * Whether `later` builds on `earlier`: the same tape in the same composition or on the same track, or tape
 * within a frame of it (an edit moves its edge that far, rather than leave less). A silence and a cut of the
 * same words do not: one is on the track, the other in the composition, and each is the same without the
 * other. And a stretch over several clips builds on whatever took a clip away there: they may be neighbours
 * only since.
 */
export function buildsOn(later: Deed, earlier: Deed): boolean {
  const a = plain(later), b = plain(earlier);
  if ("runs" in a && a.runs.length > 1 && "comp" in b && b.comp === a.comp && tookAClip(b)) return true;
  return shareTape(later, earlier, MIN_TRIM_DUR);
}
/** Whether they touch some of the same tape, in the same composition or on the same track. */
export const shareTape = (a: Deed, b: Deed, within?: number): boolean => touched(a).some((x) => touched(b).some((y) => x.home === y.home && tapesMeet(x.tape, y.tape, within)));
