/**
 * unplaced.ts — the draft lines a build found no audio for: why, and the one list of them.
 *
 * Every such line is in the composition all the same, as a text-only clip (the emitters read
 * `SegmentMatch.scriptClip`), so nothing the draft asks for goes missing without a trace.
 */

import { formatTimeHundredths } from "../utils.js";
import type { BuildReportEntry } from "./build-composition.js";
import type { Stretch } from "./joined-line.js";

export type Unplaced =
  /** The draft speaker has no recording. */
  | { kind: "no-mapping" }
  /** No free step found the words, and the LLM tier was not asked. */
  | { kind: "not-found" }
  /** The words fit more than one place: the start of each (of the first two, for the fuzzy step). */
  | { kind: "ambiguous"; at: number[] }
  /** Its words are on the tape in separate stretches, and the draft has no `...` between them. */
  | { kind: "joined"; stretches: Stretch[] }
  /** The LLM tier's embedding pre-filter, or the LLM itself, says it was never said. */
  | { kind: "embedding-none" | "llm-none" }
  /** The LLM named words that are not in the recording. */
  | { kind: "unlocatable" }
  /** A match below the confidence the build accepts. */
  | { kind: "low-confidence"; confidence: number }
  /** Words the sequence gave to the other speaker, that already play inside the lines around it. */
  | { kind: "covered" };

/** Why a line has no audio, in words for the person who wrote the draft. */
export function whyUnplaced(u: Unplaced): string {
  switch (u.kind) {
    case "no-mapping":
      return "no recording for this speaker (--speakers)";
    case "not-found":
      return "its words are not in the recording as written (--llm-match looks for a paraphrase)";
    case "ambiguous":
      return `fits more than one place (${u.at.slice(0, 4).map(formatTimeHundredths).join(", ")}${u.at.length > 4 ? ", …" : ""}): pin one with {@t}, or quote more of it`;
    case "joined": {
      const joins = u.stretches.slice(0, -1).map((s) => `'${s.text.split(" ").slice(-4).join(" ")}'`);
      const where = u.stretches.map((s) => `${formatTimeHundredths(s.startTime)}-${formatTimeHundredths(s.endTime)}`);
      return `joins ${u.stretches.length} stretches — add \`...\` after ${joins.join(" and after ")} (${where.join(" + ")})`;
    }
    case "embedding-none":
      return "nothing like it in the recording (embedding pre-filter)";
    case "llm-none":
      return "not said in the recording (LLM)";
    case "unlocatable":
      return "the LLM's passage is not in the recording";
    case "low-confidence":
      return `best match too weak (${u.confidence.toFixed(2)})`;
    case "covered":
      return "said under the other speaker; it already plays inside the lines around it";
  }
}

/** The list at the end of a build: speaker, text and why, one line each. Empty when all is placed. */
export function unplacedLines(report: readonly BuildReportEntry[]): string[] {
  const left = report.filter((r) => r.unplaced);
  if (left.length === 0) return [];
  return [
    `${left.length} line(s) not placed: each is in the composition as text with no audio`,
    ...left.map((r) => {
      const text = r.text.length > 90 ? r.text.slice(0, 90) + "…" : r.text;
      return `  ${r.speaker}: "${text}" — ${whyUnplaced(r.unplaced!)}`;
    }),
  ];
}

export function printUnplaced(report: readonly BuildReportEntry[] | undefined): void {
  const lines = unplacedLines(report ?? []);
  if (lines.length) console.log("\n" + lines.join("\n"));
}
