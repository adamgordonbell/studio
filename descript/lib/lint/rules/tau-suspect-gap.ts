/**
 * Rule: tau-suspect-gap
 *
 * A clip plays 2 s or more that no word covers, and most of it is not silent: the script reads blank there
 * while something is heard. It is speech the transcript missed, a laugh, music, or a clip that runs past
 * what it was cut for. Listen before deleting any of it.
 *
 * A wordless stretch that IS silent is a pause, and the pause is `tau-silence`'s row, which then says how
 * long there are no words. Both rules read one reckoning (lint/pauses.ts), so no stretch of time is in a row
 * of each: where a gap is partly silent the row is on its longest piece with sound. Without audio nothing can
 * tell the two apart, and the rule does not run.
 *
 * Severity: warn. No fix: what to do about it is for an ear.
 */

import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { compClip } from "../subject.js";
import type { CompT, PlayDur } from "../../clock-types.js";
import { renderedDuration } from "../../coordinate-clock.js";
import { pausesOf } from "../pauses.js";

export interface TauSuspectGapPayload {
  tauId: string;
  tauIndex: number;
  seqOffset: number;
  compTime: CompT; // where the sound with no words begins: the jump target
  compTimeEnd: CompT;
  /** the whole stretch without words, what of it is silent included */
  maxGap: PlayDur;
  uncoveredSec: PlayDur;
  audioDur: PlayDur;
  textSnippet: string;
}

export const tauSuspectGapRule = defineRule({
  name: "tau-suspect-gap",
  description:
    "A clip plays 2 s or more with no words, and most of it is not silent: speech the transcript missed, a laugh, music, or a clip that runs on too long. Listen before deleting, never auto-fix. A silent stretch is tau-silence's.",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["mix", "project"],

  check(inp) {
    const issues: Issue<"tau-suspect-gap">[] = [];
    for (const view of inp.comps) {
      if (!view.isCut) continue;
      const gaps = [...(pausesOf(inp, view)?.gaps ?? [])].sort((a, b) => b.size - a.size);
      for (const { clip: { tau, a: seg, index, start }, size, silent, sounding: [compTime, compTimeEnd], uncovered } of gaps) {
        const textSnippet = (tau.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 60);
        issues.push({
          rule: "tau-suspect-gap",
          severity: "warn",
          at: atComp(compTime, compTimeEnd),
          message: `${size.toFixed(2)}s gap${silent > 0 ? `, ${silent.toFixed(2)}s of it silent` : ""} — search ${textSnippet ? `"${textSnippet}"` : "(no text — jump by timestamp)"}`,
          subject: compClip(tau.id, view.id),
          fixable: false,
          data: { tauId: tau.id, tauIndex: index + 1, seqOffset: start, compTime, compTimeEnd, maxGap: size, uncoveredSec: uncovered, audioDur: renderedDuration(seg), textSnippet },
        });
      }
    }
    return issues;
  },
});
