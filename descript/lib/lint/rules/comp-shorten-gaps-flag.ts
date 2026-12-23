/**
 * Rule: comp-shorten-gaps-flag
 *
 * A composition carrying `features.shorten_word_gaps: true` crashes the
 * Descript web editor ("Something went wrong") the next time the Shorten
 * word gaps feature is opened on it:
 *
 *   a: no track for id
 *     at vt.getTrackData        (chunk 8298)
 *
 * Descript writes this flag when the feature's shortenings are APPLIED to a
 * comp. With the flag present, reopening the feature takes a render path with
 * an unguarded empty reverse-attribution ({trackId: undefined}) and the main
 * editor error-boundary dies; without it, the same content works (the lone
 * undefined attribution is tolerated in the panel path).
 *
 * Isolated 2026-07-09/10 in "122 roundtrip-lab" via six comp variants — the
 * flag is necessary (crasher minus flag works) and sufficient (healthy built
 * comp plus flag crashes, and Descript's own NATIVE comp plus flag crashes).
 * Document content — tau geometry, applied gap trims — is irrelevant.
 *
 * ROOT CAUSE (found after this rule shipped): the flag is only the TRIGGER.
 * The underlying error was OUR wrong-schema alignmentSource on the combined
 * ref ({index, mediaRefId} instead of Descript's {offset, duration, sceneId,
 * tauId} intervals) — see seq-alignment-source-schema, which guards the cause.
 * With a correct-schema alignmentSource the flag is harmless (verified live
 * 2026-07-10: flag + panel open renders the full results pane, no crash).
 * This rule stays as defense-in-depth: on a document whose alignmentSource
 * is broken, stripping the flag de-escalates a whole-editor crash back to a
 * tolerated panel error, and removing a stale "applied here" marker after a
 * programmatic rebuild is correct anyway.
 *
 * NOTE: scoped to shorten_word_gaps, the proven-fatal flag. Other feature
 * flags (e.g. filler_word_removal) are not flagged by this rule.
 */

import { defineRule, type Issue, type Repair } from "../types.js";
import { compositionSubject } from "../subject.js";

const FATAL_FLAG = "shorten_word_gaps";

export interface CompShortenGapsFlagPayload {
  compId: string;
}

export const compShortenGapsFlagRule = defineRule({
  name: "comp-shorten-gaps-flag",
  description: `Composition has features.${FATAL_FLAG} set (Descript writes it on apply) — reopening Shorten word gaps on such a comp crashes the editor; fix removes the flag.`,

  check({ comps }) {
    const issues: Issue<"comp-shorten-gaps-flag">[] = [];
    for (const { comp } of comps) {
      const features = comp.features;
      if (!features || !features[FATAL_FLAG]) continue;
      issues.push({
        rule: "comp-shorten-gaps-flag",
        severity: "error",
        message: `features.${FATAL_FLAG} is set — next Shorten word gaps open crashes the editor on this comp`,
        subject: compositionSubject(comp.id),
        fixable: true,
        data: { compId: comp.id },
      });
    }
    return issues;
  },
});

export const compShortenGapsFlagRepair: Repair<"comp-shorten-gaps-flag"> = {
  on: "composition",
  edits: (_project, issues) => issues.map(({ data }) => ({ type: "removeCompositionFeatures", compositionId: data.compId, features: [FATAL_FLAG] })),
};
