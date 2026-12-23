/**
 * Rule: anchor-location-fractional (assertion)
 *
 * Marker / card-boundary / pin / cue components carry a `tauAnchor.location`
 * which Descript expects to be an INTEGER character offset into the tau's
 * text. The web client calls `getTimeOffsetForTextOffset(location)` which
 * asserts integer (chunk-5007/76768 → 143948 `j` comparator). When fractional
 * values slip through, Descript throws:
 *
 *   r: Expected offset to be an integer
 *     at dt.getTimeOffsetForTextOffset
 *
 * Pre-fix, our first re-anchoring code (since deleted) wrote time fractions (0..1) instead of
 * char offsets, so `replaceTau` calls in compositions with markers produced
 * fractional locations whenever an earlier tau's duration changed.
 *
 * Fix is applied automatically by the repair every load makes
 * (lib/load-heals.ts) — saving the project after load persists the integer-only
 * locations.
 */

import { fractionalPlaces } from "../../load-heals.js";
import { defineRule, type Issue } from "../types.js";

export interface AnchorLocationFractionalPayload {
  compId: string;
  count: number;
}

export const anchorLocationFractionalRule = defineRule({
  name: "anchor-location-fractional",
  description: "Marker/card/pin component with non-integer tauAnchor.location — violates Descript's integer char-offset contract; Descript crashes on the broken comp with 'Expected offset to be an integer'.",
  class: "assertion",
  fixViaSave: true,

  check({ comps }) {
    const issues: Issue<"anchor-location-fractional">[] = [];
    for (const { comp, name: compName } of comps) {
      const found = fractionalPlaces(comp); // the repair's own list: what it reports is what a load mends
      const count = found.length;
      if (count === 0) continue;
      const worst = Math.max(...found.map(({ was }) => Math.abs(was - Math.round(was))));

      issues.push({
        rule: "anchor-location-fractional",
        severity: "error",
        message: `${count} component(s) have non-integer tauAnchor.location (worst drift: ${worst.toFixed(3)})`,
        location: `composition "${compName}"`,
        fixable: true,
        data: { compId: comp.id, count },
      });
    }
    return issues;
  },
});
