// Stat counters, title cards and lower thirds (docs/titles-stats.md): what the planner adds to their entries. The
// face samples over the block, for the compositor to put a stat, a tag or a lower third beside the person
// (src/compositor/titles-layout.ts); and for chips, when each one's words are spoken, so a chip enters on its word.
import type { FaceBoundsSample, Token } from "../types/timeline";
import { timeTypeWords, typeFaces } from "./type-block";

/** The least time a chip is on screen before its block ends; a chip whose word comes later is an error. */
const CHIP_MIN_MS = 400;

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
    // a word heard just past the block (timeTypeWords looks a little past its end) would bring its chip in as the
    // block leaves, or after it: a flash, or nothing. Say so, as `chart at=` does, rather than drop the chip.
    timed.forEach((l, i) => {
      const w = l.words[0];
      if (w?.matched && w.startMs > endMs - CHIP_MIN_MS)
        throw new Error(
          `tag chip "${lines[i]}": its word "${w.text}" is spoken at ${(w.startMs / 1000).toFixed(2)}s, ` +
            `too late for the block (ends ${(endMs / 1000).toFixed(2)}s). Bold a phrase that covers it, or lengthen pad=`,
        );
    });
    out.lineStartMs = timed.map((l) => (l.words[0]?.matched ? l.startMs : null));
  }
  return out;
}
