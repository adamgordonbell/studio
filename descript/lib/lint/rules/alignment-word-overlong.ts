/**
 * Rule: alignment-word-overlong (assertion)
 *
 * STT-produced alignment data sometimes contains words with grossly inflated
 * endTimes (a single word spanning tens of seconds across what is actually a
 * pause or cross-talk gap). When the build pipeline matches a passage whose
 * last word is one of these, the resulting composition tau inherits the bogus
 * endTime and plays minutes of audio while showing only a few words of text.
 *
 * Fix is applied automatically by the clamp in `resolveProject` — saving the
 * project after load persists the cleaned alignment. A word that a clip would lose or gain by
 * it is left alone (lib/load-heals.ts), and stays reported, not as fixable, until that clip is changed.
 */

import { endRepairs, MAX_WORD_DURATION } from "../../load-heals.js";
import { defineRule, type Issue } from "../types.js";

export interface AlignmentWordOverlongPayload {
  mediaRefId: string;
  count: number;
  worst: number;
  /** how many of them the clamp leaves: a clip would lose or gain the word */
  kept: number;
}

export const alignmentWordOverlongRule = defineRule({
  name: "alignment-word-overlong",
  description: "STT alignment word with duration exceeding 2.0s — a word cannot span this much speech, so the inflated endTime is always bad data from a recognizer that failed to terminate cleanly across a pause or cross-talk.",
  class: "assertion",
  fixViaSave: true,

  check({ doc, whole }) {
    const issues: Issue<"alignment-word-overlong">[] = [];
    // what a load of the whole project mends: a clip of any composition can hold a word as it is
    let mended: ReturnType<typeof endRepairs> | undefined;

    for (const [r, ref] of (doc.mediaLibrary?.mediaRefs ?? []).entries()) {
      const alignment = ref.voiceover?.metadata?.alignment;
      if (!alignment || alignment.length === 0) continue;

      const isCombined = (ref.audio?.trackSceneIds?.length ?? 0) > 0;
      const refLabel = ref.displayName || ref.name || ref.id.substring(0, 8);
      const refKind = isCombined ? "combined" : "track";

      const long = [...alignment.entries()].filter(([, w]) => w.endTime - w.startTime > MAX_WORD_DURATION);
      const count = long.length;
      if (count === 0) continue;
      const worst = Math.max(...long.map(([, w]) => w.endTime - w.startTime));
      const ends = (mended ??= endRepairs(whole)).get(r);
      const kept = long.filter(([i]) => !ends?.has(i)).length;

      issues.push({
        rule: "alignment-word-overlong",
        severity: "warn",
        message: `${count} alignment word(s) with duration > ${MAX_WORD_DURATION}s (worst: ${worst.toFixed(1)}s)${kept ? `; ${kept === count ? "" : `${kept} `}kept as stored: shorter, a clip would lose or gain the word` : ""}`,
        location: `${refKind} "${refLabel}" (${ref.id.substring(0, 8)})`,
        fixable: kept < count,
        data: { mediaRefId: ref.id, count, worst, kept },
      });
    }
    return issues;
  },
});
