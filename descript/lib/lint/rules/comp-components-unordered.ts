/**
 * Rule: comp-components-unordered (assertion)
 *
 * Descript validates every composition's anchor-track components (cards, pins, cues,
 * noAudioTrack markers) with getAreComponentsOrdered (chunk-5007/76768.js `gP` → 93399.js
 * `aU`/`N`): components must be ascending by resolved anchor TIME (tau start + within-tau
 * offset for the text location + offsetFromBaseTime/speed); on an approx-equal time the
 * same-tau tie order is (location, offsetFromBaseTime, sortTiebreaker) with a STRICTLY
 * increasing tiebreaker, and tiebreakers must never decrease across the array. A violation
 * makes the whole document invalid at load ([initial-invalid-document] DocumentInvalidError:
 * "Components are in incorrect order") and every subsequent Descript-UI edit fails. The
 * comparison itself lives in lib/component-order.ts, shared with the fix and the re-anchor pass.
 *
 * WHERE THEY COME FROM.
 *   - 2026-07-11, "122 roundtrip-lab" draft3-ours: silence-trim reanchoring collapsed two card
 *     boundaries onto the last tau, both carrying the historical hardcoded sortTiebreaker 0.002
 *     — an exact tie. Builders now assign increasing tiebreakers and the re-anchor pass runs
 *     ensureComponentTiebreakers.
 *   - 2026-09-25, a real video project: an edit removed the paragraph a heading (card +
 *     marker "5. Definition") was anchored on, and the re-anchor fallback for a vanished word
 *     picked the nearest surviving tau by SOURCE time — which, in a composition assembled from
 *     retakes in draft order, was a paragraph of the NEXT section (src 464 s vs the removed
 *     265 s take; the true neighbour played from src 2009 s). The heading landed after the
 *     next section's own heading. The fallback now stays inside the anchor's composition-order
 *     neighbourhood and the pass sorts every track it touches (doc-helpers.ts).
 *
 * FIX (sortCompositionComponents, one edit per offending track): a stable sort by the same
 * resolved time this check uses, then strictly increasing tiebreakers where a tie or a
 * decrease remains. Every component keeps its anchor — only array position and tiebreaker
 * change — so cards and markers, which the app and our code pair by anchor tau (never by
 * index), stay paired.
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import { ORDERED_TRACKS, indexTauTimes, findOrderViolations, type OrderedTrack } from "../../component-order.js";

export interface CompComponentsUnorderedPayload {
  compositionId: string;
  track: OrderedTrack;
}

export const compComponentsUnorderedRule = defineRule({
  name: "comp-components-unordered",
  description:
    "Composition anchor-track components must be ordered by resolved anchor time with strictly-increasing tiebreakers on ties — Descript rejects the whole document otherwise. Fix re-sorts the track, anchors untouched.",
  class: "assertion",
  autoFix: true,

  check({ doc }) {
    const issues: Issue<"comp-components-unordered">[] = [];
    for (const comp of doc.compositions ?? []) {
      const tauInfo = indexTauTimes(comp.timeline?.superTau?.taus ?? []);
      for (const track of ORDERED_TRACKS) {
        const comps = comp.timeline?.[track]?.components ?? [];
        for (const v of findOrderViolations(comps, tauInfo)) {
          const { prev, cur } = v;
          issues.push({
            rule: "comp-components-unordered",
            severity: "error",
            message: `${track}[${v.index - 1}→${v.index}] unordered: prev(tau ${prev.idx}, loc ${prev.loc}, off ${prev.off}, tb ${prev.tb}) vs cur(tau ${cur.idx}, loc ${cur.loc}, off ${cur.off}, tb ${cur.tb}) "${v.label}" — Descript will reject the document`,
            location: `composition "${comp.name ?? "?"}"`,
            fixable: true,
            data: { compositionId: comp.id, track },
          });
        }
      }
    }
    return issues;
  },

  fix(_project, issues) {
    // One sort per (composition, track), however many adjacent pairs it reported.
    const seen = new Set<string>();
    const edits: Edit[] = [];
    for (const issue of issues) {
      if (!issue.fixable) continue;
      const { compositionId, track } = issue.data;
      const key = `${compositionId}/${track}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edits.push({ type: "sortCompositionComponents", compositionId, track });
    }
    return edits;
  },
});
