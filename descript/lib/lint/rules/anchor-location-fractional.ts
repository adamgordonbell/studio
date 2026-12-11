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
 * Fix is applied automatically by `clampComponentLocations` in
 * `resolveProject` — saving the project after load persists the integer-only
 * locations.
 */

import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";

const TRACK_NAMES = ["noAudioTrack", "cards", "pins", "cues", "LEGACY_voiceoverMetadataTrack"] as const;

export interface AnchorLocationFractionalPayload {
  compId: string;
  count: number;
}

export const anchorLocationFractionalRule = defineRule({
  name: "anchor-location-fractional",
  description: "Marker/card/pin component with non-integer tauAnchor.location — violates Descript's integer char-offset contract; Descript crashes on the broken comp with 'Expected offset to be an integer'.",
  class: "assertion",
  fixViaSave: true,

  check({ doc }) {
    const issues: Issue<"anchor-location-fractional">[] = [];
    const comps: Composition[] = doc.compositions ?? [];
    for (const comp of comps) {
      const tl = comp.timeline;
      if (!tl) continue;
      const taus: Tau[] = tl.superTau?.taus ?? [];
      const tauIds = new Set(taus.map((t) => t.id));

      let count = 0;
      let worst = 0;
      for (const trackName of TRACK_NAMES) {
        const track = (tl as unknown as Record<string, unknown>)[trackName];
        if (!track || typeof track !== "object" || Array.isArray(track)) continue;
        const components = (track as { components?: unknown[] }).components;
        if (!Array.isArray(components)) continue;
        for (const c of components) {
          const anchor = (c as { tauAnchor?: { tauId: string; location: number } }).tauAnchor;
          if (!anchor || typeof anchor.location !== "number") continue;
          if (!tauIds.has(anchor.tauId)) continue; // dangling — separate concern
          if (!Number.isInteger(anchor.location)) {
            count++;
            const drift = Math.abs(anchor.location - Math.round(anchor.location));
            if (drift > worst) worst = drift;
          }
        }
      }
      if (count === 0) continue;

      const compName = comp.name ?? "?";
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
