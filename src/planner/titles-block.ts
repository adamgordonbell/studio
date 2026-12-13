// Stat counters, title cards and lower thirds (docs/titles-stats.md): what the planner adds to their entries. The
// face samples over the block, for the compositor to put a stat, a tag or a lower third beside the person
// (src/compositor/titles-layout.ts); and for chips, when each one's words are spoken, so a chip enters on its word.
import type { FaceBoundsSample, Token } from "../types/timeline";
import { timeTypeWords, typeFaces } from "./type-block";

export const TITLE_FAMILY = new Set(["stat", "tag", "title-style"]);

/** The props a title family entry gets from the planner, on top of its action's. */
export function titleFamilyProps(
  verb: string,
  rest: Record<string, unknown>,
  tokens: Token[],
  faceSamplesByPath: Record<string, FaceBoundsSample[]>,
  startMs: number,
  endMs: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = { faces: typeFaces(faceSamplesByPath, startMs, endMs) };
  if (verb === "tag" && rest.style === "chip") {
    // a chip whose first word is spoken in the block enters on it; the others follow the one before
    const lines = rest.lines as string[];
    const timed = timeTypeWords(lines, tokens, startMs, endMs);
    out.lineStartMs = timed.map((l) => (l.words[0]?.matched ? l.startMs : null));
  }
  return out;
}
