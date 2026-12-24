/**
 * line-outcome.ts — what became of each draft line: one value per line, and everything read off it.
 *
 * `locateSegments` gives every speech segment exactly one `LineOutcome`; each pass takes them all and
 * returns them with some replaced (`Outcomes` cannot be written to). The
 * build report, the counts and what the emitters write are all derived from it, so they can't
 * disagree about a line.
 */

import type { ScriptSegment } from "../script.js";
import { isQuote } from "../script.js";
import type { BuildCompositionStats, MatchResult, SpeakerRoute } from "../types.js";
import { newMatchPathCounters, type MatchPath } from "./match-quote.js";
import type { Unplaced } from "./unplaced.js";

/** The line has audio. */
export interface Placed {
  kind: "placed";
  /** Where the match was found, and how. */
  found: MatchResult;
  path: MatchPath;
  /** What plays: `found`, or a later start where the overlap reconcile trimmed it. */
  match: MatchResult;
  /** Its words, or one passage of them, also play in another line (reconcile: for a person to see). */
  nested?: true;
  /** Its words are in several places, and no line around it is within a minute of one: where each starts
   *  (`match` is the nearest). Said by every command, for a `{@t}` to choose (repeats.ts). */
  guess?: readonly number[];
  /** Its words are said again at once, and the lines around do not say which take: all of them (choose-places.ts). */
  takes?: readonly { start: number; end: number }[];
  route: SpeakerRoute;
}

export type LineOutcome =
  | Placed
  /** `--skip-narration`: text on purpose, never looked for. */
  | { kind: "script"; route: SpeakerRoute }
  /** No audio found: text, in the list at the end of the build. No route: no recording. */
  | { kind: "unplaced"; why: Unplaced; route?: SpeakerRoute }
  /** Placed inside another speaker's turn, which already plays it. */
  | { kind: "dropped-nested"; was: Placed };

/** Every speech line's outcome, in draft order. */
export type Outcomes = ReadonlyMap<ScriptSegment, LineOutcome>;

export const placedAt = (match: MatchResult, path: MatchPath, route: SpeakerRoute): Placed => ({ kind: "placed", found: match, path, match, route });

/** What plays for the line, or null when nothing of its own does. */
export function matchOf(o: LineOutcome | undefined): MatchResult | null {
  return o?.kind === "placed" ? o.match : null;
}

/** The recording the line's speaker is routed to. */
export function routeOf(o: LineOutcome | undefined): SpeakerRoute | undefined {
  return o?.kind === "dropped-nested" ? o.was.route : o?.route;
}

/** Whether a line goes into the composition as text: it has nothing to play, and no other line plays it. */
export const isTextClip = (o: LineOutcome | undefined): boolean => o?.kind !== "placed" && o?.kind !== "dropped-nested";

/** The LLM tier judged the line never said, as against not found: `[SCRIPT]`, not `[MISS]`. */
export const judgedUnsaid = (why: Unplaced): boolean => why.kind === "embedding-none" || why.kind === "llm-none";

/**
 * One draft segment's fate through the build, machine-readable. Emitted via
 * `BuildCompositionStats.report` so the roundtrip audit can attribute every
 * text diff to a stage: match path chosen, span found, and what the overlap
 * reconciler did to it (a `trimmed` entry's lost range is `[startTime,
 * trimmedTo)`; a `dropped` entry's audio still plays inside the containing
 * cross-talk tau).
 */
export interface BuildReportEntry {
  speaker: string;
  text: string;
  path?: MatchPath;
  confidence?: number;
  startTime?: number;
  endTime?: number;
  llmSegments?: { startTime: number; endTime: number }[];
  disposition: "kept" | "miss" | "script" | "dropped-nested" | "trimmed" | "flagged-nested";
  trimmedTo?: number;
  /** Set exactly when no audio was found for the line (`miss`, `script`): why (unplaced.ts). */
  unplaced?: Unplaced;
  /** Roundtrip verify: source words inside the placed span that the draft
   * omits — they WILL play (draft micro-drift or edge overshoot). */
  extraInSpan?: string[];
  /** Roundtrip verify: draft words not found inside the placed span. */
  missingFromSpan?: string[];
}

/** The line's row in the build report; none for a line left as text on purpose. */
export function reportEntry(seg: ScriptSegment, o: LineOutcome): BuildReportEntry | null {
  const line = { speaker: seg.speaker || "narrator", text: seg.text };
  if (o.kind === "script") return null;
  if (o.kind === "unplaced") return { ...line, disposition: judgedUnsaid(o.why) ? "script" : "miss", unplaced: o.why };
  const { found, path, match, nested } = o.kind === "placed" ? o : o.was;
  const trimmed = match.startTime !== found.startTime;
  return {
    ...line,
    path,
    confidence: found.confidence,
    startTime: found.startTime,
    endTime: found.endTime,
    ...(found.llmSegments && { llmSegments: found.llmSegments.map((s) => ({ startTime: s.startTime, endTime: s.endTime })) }),
    disposition: o.kind === "dropped-nested" ? "dropped-nested" : trimmed ? "trimmed" : nested ? "flagged-nested" : "kept",
    ...(trimmed && { trimmedTo: match.startTime }),
  };
}

/** A match at or over this is a sure one; a placed line under it counts as low confidence. */
export const HIGH_CONFIDENCE = 0.55;

type Tally = Pick<BuildCompositionStats, "matched" | "lowConfidence" | "missed" | "narrationMatched" | "narrationMissed" | "matchPaths">;

/** The build's counts. A dropped line counts as matched: it was, and its audio plays. */
export function tally(outcomes: Outcomes): Tally {
  const n: Tally = { matched: 0, lowConfidence: 0, missed: 0, narrationMatched: 0, narrationMissed: 0, matchPaths: newMatchPathCounters() };
  for (const [seg, o] of outcomes) {
    if (o.kind === "script") {
      n.matchPaths["skip-narration"]++;
    } else if (o.kind === "unplaced") {
      if (o.why.kind === "no-mapping") n.matchPaths["no-mapping"]++;
      if (judgedUnsaid(o.why)) continue;
      if (isQuote(seg)) n.missed++;
      else n.narrationMissed++;
    } else {
      const { path, found } = o.kind === "placed" ? o : o.was;
      n.matchPaths[path]++;
      if (found.confidence < HIGH_CONFIDENCE) n.lowConfidence++;
      if (isQuote(seg)) n.matched++;
      else n.narrationMatched++;
    }
  }
  return n;
}

/** The text of a line that goes in with nothing to play: a quote keeps who says it, in brackets. */
export const textClipText = (text: string, speaker?: string): string => (speaker ? `[${speaker}] ` : "") + text;

/** `textClipText` read back: the speaker a text clip names, and the line's own words. */
export function readTextClip(text: string): { speaker?: string; text: string } {
  const m = /^\[([^\]\n]+)\] (.*)$/s.exec(text);
  return m ? { speaker: m[1], text: m[2] } : { text };
}
