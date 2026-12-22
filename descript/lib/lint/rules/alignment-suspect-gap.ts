/**
 * Rule: alignment-suspect-gap (suspicion)
 *
 * The combined sequence alignment has a multi-second gap during which one of
 * the per-track alignments has words THAT STILL PLAY — usually Descript's
 * combined-sequence merger having dropped cross-talk content (often traceable
 * to an upstream alignment-word-overlong in the other track). Track words are
 * mapped through the track's scene before the gap test, so a deliberate
 * crosstalk mute (redact = gain-0 spacer) maps to nothing and no longer
 * flags — only content the sequence genuinely plays-but-doesn't-transcribe
 * remains. Still a suspicion: listen first, never auto-fix.
 *
 * Symptom in compositions: a tau covering this region renders as a long
 * silent/uncaptioned blob in Descript's UI, even though the underlying audio
 * is full of speech from the suppressed track.
 *
 * A fix() exists (rebuild the combined-seq alignment from per-track data via
 * the `rebuildSequenceAlignment` Edit) for an explicit, operator-invoked path —
 * but because the rule is a suspicion, `--fix` will never apply it
 * automatically (it would un-do an intentional mute).
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import type { MediaRef } from "../../types.js";
import { isActiveAudioTau, resolveAll, type Seg } from "../../coordinate-clock.js";
import { asSeq, asTrack, type SeqT } from "../../clock-types.js";
import { trackToSeq } from "../../audio/track-clock.js";
import { asSeqRefId, type SeqRefId } from "../../id-types.js";
import { formatTimeHours } from "../../utils.js";

const MIN_GAP_SECONDS = 5.0;
const MIN_SUPPRESSED_WORDS = 3;

/** The combined-seq gap (sequence clock), also as seqStart/seqEnd for the FST jump. */
export interface AlignmentSuspectGapPayload {
  mediaRefId: SeqRefId;
  gapStart: SeqT;
  gapEnd: SeqT;
  seqStart: SeqT;
  seqEnd: SeqT;
  fillers: { refId: string; words: number }[];
}

export const alignmentSuspectGapRule = defineRule({
  name: "alignment-suspect-gap",
  description: "Combined-sequence alignment has a multi-second gap that another track's alignment fills with words — either cross-talk Descript's merger dropped (traceable to an upstream alignment-word-overlong) OR a deliberate manual crosstalk mute. Listen first; never auto-fix.",
  class: "suspicion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  check({ doc }) {
    const issues: Issue<"alignment-suspect-gap">[] = [];
    const refs = doc.mediaLibrary?.mediaRefs ?? [];
    const refById = new Map<string, MediaRef>();
    for (const r of refs) refById.set(r.id, r);

    for (const combined of refs) {
      const trackSceneIds = combined.audio?.trackSceneIds;
      if (!trackSceneIds || trackSceneIds.length === 0) continue;

      const combinedAlign = combined.voiceover?.metadata?.alignment;
      if (!combinedAlign || combinedAlign.length === 0) continue;

      // Resolve constituent track mediaRefs via sequenceScenes. The combined
      // alignment is on the SEQUENCE clock; each track alignment is on its RAW
      // source clock — map every track word's start through the track's scene
      // (the very scene this sequence composes) before testing gap membership
      // (see lib/audio/track-clock.ts). A word whose source instant is cut maps
      // to nothing and can't fill a gap.
      const seqScenes = doc.sequenceScenes ?? [];
      const trackRefs: { ref: MediaRef; starts: number[] }[] = [];
      for (const sceneId of trackSceneIds) {
        const scene = seqScenes.find((s) => s.id === sceneId);
        const taus = scene?.timeline?.superTau?.taus ?? [];
        const trackRefId = taus.find(isActiveAudioTau)?.audioSegment.mediaRefId; // a track can open with a spacer, which cites no ref
        if (!trackRefId) continue;
        const ref = refById.get(trackRefId);
        if (!ref) continue;
        const segs: Seg[] = [];
        for (const slot of resolveAll(taus)) {
          if (slot.kind === "audio" && (slot.tau.audioSegment?.gain ?? 1) > 0) segs.push(slot.seg);
        }
        const starts = (ref.voiceover?.metadata?.alignment ?? [])
          .map((w) => trackToSeq(segs, asTrack(w.startTime))) // a track ref's alignment is on its own clock
          .filter((t): t is SeqT => t != null)
          .sort((a, b) => a - b);
        trackRefs.push({ ref, starts });
      }
      if (trackRefs.length === 0) continue;

      const combinedLabel = combined.displayName || combined.name || combined.id.substring(0, 8);

      for (let i = 0; i < combinedAlign.length - 1; i++) {
        const gapStart = asSeq(combinedAlign[i].endTime); // a combined ref's alignment is on the sequence clock
        const gapEnd = asSeq(combinedAlign[i + 1].startTime);
        const gap = gapEnd - gapStart;
        if (gap < MIN_GAP_SECONDS) continue;

        const fillers: { ref: MediaRef; words: number }[] = [];
        for (const { ref: tref, starts } of trackRefs) {
          let count = 0;
          for (const st of starts) {
            if (st >= gapStart && st < gapEnd) count++;
            else if (st >= gapEnd) break;
          }
          if (count >= MIN_SUPPRESSED_WORDS) fillers.push({ ref: tref, words: count });
        }
        if (fillers.length === 0) continue;

        const summary = fillers
          .map((f) => `${f.ref.displayName || f.ref.id.substring(0, 8)}: ${f.words}w`)
          .join(", ");
        const t = (s: number) => formatTimeHours(Math.round(s));
        issues.push({
          rule: "alignment-suspect-gap",
          severity: "warn",
          message: `combined-seq has ${gap.toFixed(0)}s gap ${t(gapStart)}–${t(gapEnd)}; per-track has speech (${summary})`,
          location: `combined "${combinedLabel}" (${combined.id.substring(0, 8)})`,
          fixable: false, // suspicion — may be an intentional mute; never auto-fix
          // gapStart/gapEnd are sequence-clock (the combined alignment IS the sequence
          // clock). Also expose them as seqStart/seqEnd — the field the FST lint
          // post-processing maps to comp time to make this global row jumpable.
          data: { mediaRefId: asSeqRefId(combined.id), gapStart, gapEnd, seqStart: gapStart, seqEnd: gapEnd, fillers: fillers.map(f => ({ refId: f.ref.id, words: f.words })) },
        });
      }
    }
    return issues;
  },

  fix(_project, issues) {
    // One rebuild per affected sequence regardless of how many gaps it has.
    const seen = new Set<SeqRefId>();
    const edits: Edit[] = [];
    for (const issue of issues) {
      const refId = issue.data.mediaRefId;
      if (seen.has(refId)) continue;
      seen.add(refId);
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: refId });
    }
    return edits;
  },
});
