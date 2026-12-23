/**
 * Rule: tau-trim-candidate (suspicion)
 *
 * Surfaces EXTERNAL word-trim candidates as advisory findings — the
 * findings-only vehicle for editorial micro-trims (the draft2-edited parity
 * W-list on a real episode). Candidates live in a JSON file in the project's label folder, which
 * the lint caches stamp, so a new or changed file is seen at the next lint:
 *
 *   .labels/<project id>/trim-candidates-<slug>.json
 *   { projectId, comp, candidates: [{ text, srcStart, srcEnd, mediaRefId }] }
 *
 * Nothing is pre-applied: each candidate is one Problems-panel row with a jump
 * target, and acting on it (trim in Descript / FST) is entirely optional. The
 * candidate's position is re-derived at lint time from its SOURCE span, so rows
 * stay correct as the composition is edited; a candidate whose span no longer
 * plays in the comp (already trimmed) simply stops appearing.
 *
 * This replaced the pre-applied `apply-strikes` flow for review purposes —
 * strikes required manually backing out every disagreement; findings don't.
 */

import { asComp, asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { audioTauAt } from "../../types.js";

export type TauTrimCandidatePayload = {
  compName: string;
  compTime: number;
  text: string;
} & SeqSpan;

export const tauTrimCandidateRule = defineRule({
  name: "tau-trim-candidate",
  description:
    "External editorial word-trim candidate (trim-candidates-*.json in the project's label folder) — an advisory finding with a jump target, nothing pre-applied. Act on it or ignore it; a candidate already trimmed out of the comp stops appearing. Never auto-fixed.",
  class: "suspicion",

  needs: ["trimCandidates"],

  check({ doc, comps, trimCandidates }) {
    const issues: Issue<"tau-trim-candidate">[] = [];
    const files = trimCandidates.filter(
      (f) => !f.projectId || !doc.projectId || f.projectId === doc.projectId,
    );
    if (files.length === 0) return issues;

    for (const { isCut, name: compName, taus, starts } of comps) {
      if (!isCut) continue;

      for (const file of files) {
        if (file.comp && file.comp !== compName) continue;
        for (const cand of file.candidates) {
          // Locate the candidate's source span in the CURRENT comp (survives edits).
          const mid = (cand.srcStart + cand.srcEnd) / 2;
          const i = taus.findIndex((t) => {
            const a = t.audioSegment;
            if (!a?.mediaRefId || a.offset == null || a.duration == null) return false;
            if (cand.mediaRefId && a.mediaRefId !== cand.mediaRefId) return false;
            return a.offset <= mid && mid < a.offset + a.duration;
          });
          if (i < 0) continue; // already trimmed out — nothing to review
          const a = audioTauAt(taus, i).audioSegment;
          const compTime = starts[i] + (mid - a.offset) / (a.speed || 1);
          issues.push({
            rule: "tau-trim-candidate",
            severity: "warn",
            at: atComp(asComp(compTime)),
            message: `trim candidate "${cand.text}" (${(cand.srcEnd - cand.srcStart).toFixed(2)}s) — optional editorial cut`,
            location: `composition "${compName}"`,
            fixable: false,
            data: {
              compName,
              compTime,
              text: cand.text,
              ...seqSpan(asSeq(cand.srcStart), asSeq(cand.srcEnd)), // matched against clip offsets above: the clip's ref clock
            },
          });
        }
      }
    }
    return issues;
  },
});
