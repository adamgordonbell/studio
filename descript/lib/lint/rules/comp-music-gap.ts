/**
 * Rule: comp-music-gap
 *
 * More than 90 s without music between two beds of a composition. It may well be meant: most of an episode has none.
 * Before the first bed and after the last one is no gap.
 *
 * Severity: warn (info in the editor's list). No fix.
 */
import { atComp } from "../finding-time.js";
import { compositionSubject } from "../subject.js";
import { defineRule, type Issue } from "../types.js";
import { later, type CompT, type PlayDur } from "../../clock-types.js";
import { musicBeds } from "../../fst/music-view.js";

/** s */
const LONGEST = 90;

export type CompMusicGapPayload = { compTime: CompT; compTimeEnd: CompT; durationS: PlayDur };

export const compMusicGapRule = defineRule({
  name: "comp-music-gap",
  description: `More than ${LONGEST} s without music between two beds of a composition. It may be meant.`,
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["project"],

  check(inp) {
    const issues: Issue<"comp-music-gap">[] = [];
    for (const rc of inp.project.compositions) {
      let last: CompT | undefined;
      for (const bed of musicBeds(inp.project.doc, rc)) {
        const durationS = last === undefined ? 0 : bed.start - last;
        if (last !== undefined && durationS > LONGEST) issues.push({
          rule: "comp-music-gap",
          severity: "warn",
          at: atComp(last, bed.start),
          message: `${durationS.toFixed(0)} s without music between two beds`,
          subject: compositionSubject(rc.composition.id, bed.id),
          fixable: false,
          data: { compTime: last, compTimeEnd: bed.start, durationS },
        });
        last = last === undefined ? bed.end : later(last, bed.end);
      }
    }
    return issues;
  },
});
