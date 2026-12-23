/**
 * Rule: tau-strike (suspicion; doc-only)
 *
 * Surfaces every BLOCKED (struck) tau in a composition as its own reviewable
 * item — the strike-review category. `apply-strikes` pre-applies word trims as
 * blocked taus (muted, reversible); this rule is how those pending trims show
 * up in the Problems panel, one row per strike with the struck text and a jump
 * target, so review is per-item: agree → leave struck (it gets excised at the
 * final cut-down), disagree → unblock in Descript and the word returns.
 *
 * A suspicion by definition — every strike is an editorial candidate awaiting
 * a verdict, never auto-fixed.
 */

import { asComp, asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { renderedDuration } from "../../coordinate-clock.js";

export type TauStrikePayload = {
  compName: string;
  compTime: number;
  text: string;
  duration: number;
  tauId: string;
} & SeqSpan;

export const tauStrikeRule = defineRule({
  name: "tau-strike",
  description:
    "Blocked (struck) tau — a pre-applied, reversible word trim awaiting review. One item per strike with the struck text and a jump target. Agree → leave struck; disagree → unblock in Descript. Never auto-fixed.",
  class: "suspicion",

  check({ comps }) {
    const issues: Issue<"tau-strike">[] = [];
    for (const { isCut, name: compName, recorded } of comps) {
      if (!isCut) continue;

      for (const { tau, a, start: compStart } of recorded) {
        if (!tau.isBlocked) continue;
        const dur = renderedDuration(a);
        const text = (tau.text?.string ?? "").trim() || "(no text)";
        issues.push({
          rule: "tau-strike",
          severity: "warn",
          at: atComp(asComp(compStart)),
          message: `struck "${text}" (${dur.toFixed(2)}s muted) — review: keep struck or unblock`,
          location: `composition "${compName}"`,
          fixable: false,
          data: {
            compName,
            compTime: compStart + Math.min(0.05, dur / 2), // jump inside the strike
            text,
            duration: dur,
            ...seqSpan(asSeq(a.offset), asSeq(a.offset + a.duration)), // the clip's own offsets
            tauId: tau.id,
          },
        });
      }
    }
    return issues;
  },
});
