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
 * it is left alone (lib/load-heals.ts), and stays reported until that clip is changed.
 */

import { MAX_WORD_DURATION } from "../../load-heals.js";
import { defineRule, type Issue } from "../types.js";

export interface AlignmentWordOverlongPayload {
  mediaRefId: string;
  count: number;
  worst: number;
}

export const alignmentWordOverlongRule = defineRule({
  name: "alignment-word-overlong",
  description: "STT alignment word with duration exceeding 2.0s — a word cannot span this much speech, so the inflated endTime is always bad data from a recognizer that failed to terminate cleanly across a pause or cross-talk.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)
  fixViaSave: true,

  check({ doc }) {
    const issues: Issue<"alignment-word-overlong">[] = [];
    const refs = doc.mediaLibrary?.mediaRefs || [];

    for (const ref of refs) {
      const alignment = ref.voiceover?.metadata?.alignment;
      if (!alignment || alignment.length === 0) continue;

      const isCombined = (ref.audio?.trackSceneIds?.length ?? 0) > 0;
      const refLabel = ref.displayName || ref.name || ref.id.substring(0, 8);
      const refKind = isCombined ? "combined" : "track";

      let count = 0;
      let worst = 0;
      for (let i = 0; i < alignment.length; i++) {
        const w = alignment[i];
        const dur = w.endTime - w.startTime;
        if (dur > MAX_WORD_DURATION) {
          count++;
          if (dur > worst) worst = dur;
        }
      }
      if (count === 0) continue;

      issues.push({
        rule: "alignment-word-overlong",
        severity: "warn",
        message: `${count} alignment word(s) with duration > ${MAX_WORD_DURATION}s (worst: ${worst.toFixed(1)}s)`,
        location: `${refKind} "${refLabel}" (${ref.id.substring(0, 8)})`,
        fixable: true,
        data: { mediaRefId: ref.id, count, worst },
      });
    }
    return issues;
  },
});
