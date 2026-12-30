/**
 * Rule: comp-music-repeats (needs the music's recordings)
 *
 * A bed that plays one bar over and over: the same bar more than 3 times running, or fewer than 5 different bars in
 * some 16 running (in a bed of 8 to 15 bars, fewer than 3 in all of it). How two bars are told to be the same, and
 * where the limits come from: lib/fst/music-variety.ts.
 *
 * A bed whose tempo nothing says has no bars to compare: the run says so (`lacking`, lint/inputs.ts).
 *
 * Severity: warn. No fix: which other bars to play is a matter of taste.
 */
import { atComp } from "../finding-time.js";
import { compositionSubject } from "../subject.js";
import { defineRule, type Issue } from "../types.js";
import type { CompT } from "../../clock-types.js";
import { unheard, varietyOf, varietySaid } from "../../fst/music-variety.js";
import { musicBeds } from "../../fst/music-view.js";

export type CompMusicRepeatsPayload = {
  /** one bar over and over, or few different ones */
  category: "run" | "few";
  compTime: CompT;
  compTimeEnd: CompT;
  /** bars of the bed, from 1 */
  bars: [from: number, to: number];
};

export const compMusicRepeatsRule = defineRule({
  name: "comp-music-repeats",
  description: "A music bed plays the same bar more than 3 times running, or has fewer than 5 different bars in some 16. It may bore: listen, and give it other bars.",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["project", "music"],

  check(inp) {
    const issues: Issue<"comp-music-repeats">[] = [];
    for (const rc of inp.project.compositions) for (const bed of musicBeds(inp.project.doc, rc)) {
      const v = varietyOf(bed, inp.music);
      if (unheard(v)) continue;
      for (const d of v.dull) issues.push({
        rule: "comp-music-repeats",
        severity: "warn",
        at: atComp(d.start, d.end),
        message: `music: ${d.says} (bars ${d.from}–${d.to} of the bed; ${varietySaid(v)})`,
        subject: compositionSubject(rc.composition.id, bed.id),
        which: `${d.kind} from ${d.layer}`,
        fixable: false,
        data: { category: d.kind, compTime: d.start, compTimeEnd: d.end, bars: [d.from, d.to] },
      });
    }
    return issues;
  },
});
