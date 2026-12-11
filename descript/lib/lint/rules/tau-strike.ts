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
 * a verdict, never auto-fixed. The audible-cut audit (tau-energy-cut) skips
 * faces adjacent to blocked taus for the same reason: the mute is transient
 * state, and its edges belong to THIS review, not the cut audit.
 */

import { asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import { tauCompStarts } from "../../coordinate-clock.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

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

  check({ doc }) {
    const issues: Issue<"tau-strike">[] = [];
    const comps: Composition[] = doc.compositions ?? [];
    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      const audioTaus = taus.filter((t) => t.audioSegment?.mediaRefId);
      if (audioTaus.length < MIN_AUDIO_TAUS) continue;
      const compName = comp.name ?? "?";
      const starts = tauCompStarts(taus);

      taus.forEach((tau, i) => {
        if (!tau.isBlocked) return;
        const a = tau.audioSegment;
        if (!a?.mediaRefId || a.offset == null || a.duration == null) return;
        const compStart = starts[i];
        const dur = a.duration / (a.speed || 1);
        const text = (tau.text?.string ?? "").trim() || "(no text)";
        issues.push({
          rule: "tau-strike",
          severity: "warn",
          message: `${mss(compStart)}: struck "${text}" (${dur.toFixed(2)}s muted) — review: keep struck or unblock`,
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
      });
    }
    return issues;
  },
});
