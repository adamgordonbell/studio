/**
 * Rule: tau-pertrack-source
 *
 * NOTE on class: tagged `assertion` per the rename taxonomy (a comp tau pointing
 * at a per-track ref is structurally the "wrong" source). But see the legitimate
 * cases below — duplicate-audio mode uses per-track refs *intentionally* — so
 * this is arguably a `suspicion`. It has no fix(), so the class is behaviourally
 * moot today (nothing auto-fixes either way); the label only affects how the
 * issue is presented. Revisit if a fix() is ever added.
 *
 * A composition tau whose audioSegment.mediaRefId points at an individual
 * track (sequenceScene.mediaRefId) instead of the combined sequence's
 * mediaRefId. Descript shows these clips as "from file" — sequence-level
 * edits (continuer removal, EQ) won't apply, and "go to source" navigates
 * to the raw file rather than the sequence.
 *
 * NOT always a bug. Legitimate cases:
 *   - duplicate-audio mode (same recording on multiple camera tracks → per-track
 *     ref is used for clean single-speaker resolution; see CLAUDE.md "Key rules"
 *     and lib/script-convert.ts:73)
 *   - older transcript-edit output that intentionally targeted a single track
 *
 * Treat this rule as INFORMATIONAL: it surfaces every per-track-referenced
 * comp tau with its source-file offset/duration, so you can audit which clips
 * in which comps came from raw track audio. Severity = warn, fixable = false.
 *
 * Output shape (per issue):
 *   composition "<comp>" tau#<n> @ seq <hh:mm:ss.xxx>
 *     source: <track-display-name> @ <hh:mm:ss.xxx> +<duration>s
 *     text: "<snippet>"
 */

import { defineRule, type Issue } from "../types.js";
import type { Tau, MediaRef, SequenceScene } from "../../types.js";

export interface TauPertrackSourcePayload {
  compName: string;
  tauId: string;
  tauIndex: number;
  seqOffset: number;     // tau position within composition timeline (sequence clock)
  sourceRefId: string;
  sourceName: string;
  sourceOffset: number;  // tau's source-file in-point (source clock)
  duration: number;
  textSnippet: string;
}

function fmtTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "?";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

function refDisplay(ref: MediaRef | undefined): string {
  if (!ref) return "<unknown>";
  return ref.displayName || ref.name || ref.id.substring(0, 8);
}

export const tauPertrackSourceRule = defineRule({
  name: "tau-pertrack-source",
  description: "Composition tau references a per-track mediaRefId rather than a combined-sequence ref (informational — legitimate in duplicate-audio mode).",
  class: "assertion",

  check({ doc }) {
    const issues: Issue<"tau-pertrack-source">[] = [];

    const refs = doc.mediaLibrary?.mediaRefs ?? [];
    const refById = new Map<string, MediaRef>();
    for (const r of refs) refById.set(r.id, r);

    // Track refs = the set of every sequenceScene's mediaRefId. Anything in
    // here, used as a comp tau's mediaRefId, is a "per-track" reference.
    const sequenceScenes: SequenceScene[] = doc.sequenceScenes ?? [];
    const trackRefIds = new Set<string>();
    for (const scene of sequenceScenes) {
      // SequenceScene timeline taus reference the track's own mediaRefId.
      // Pull it from the first audio-bearing tau (each scene's taus all share it).
      const taus: Tau[] = scene.timeline?.superTau?.taus ?? [];
      for (const t of taus) {
        const id = t.audioSegment?.mediaRefId;
        if (id) {
          trackRefIds.add(id);
          break;
        }
      }
    }

    // Walk every comp tau; flag if its mediaRefId is in the track set.
    let compIdx = 0;
    for (const comp of doc.compositions ?? []) {
      compIdx++;
      const compName = comp.name ?? `composition #${compIdx}`;
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];

      let seqClock = 0; // running sum of tau durations = sequence offset within comp
      let tauIdx = 0;
      for (const tau of taus) {
        tauIdx++;
        const seg = tau.audioSegment;
        const dur = seg?.duration ?? 0;

        if (seg?.mediaRefId && trackRefIds.has(seg.mediaRefId)) {
          const ref = refById.get(seg.mediaRefId);
          const snippet = (tau.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 80);
          const payload: TauPertrackSourcePayload = {
            compName,
            tauId: tau.id,
            tauIndex: tauIdx,
            seqOffset: seqClock,
            sourceRefId: seg.mediaRefId,
            sourceName: refDisplay(ref),
            sourceOffset: seg.offset ?? 0,
            duration: dur,
            textSnippet: snippet,
          };
          issues.push({
            rule: "tau-pertrack-source",
            severity: "warn",
            message:
              `tau#${tauIdx} (${tau.id.substring(0, 8)}) @ seq ${fmtTime(seqClock)} ` +
              `→ track "${payload.sourceName}" @ src ${fmtTime(payload.sourceOffset)} +${dur.toFixed(2)}s` +
              (snippet ? ` — "${snippet}"` : ""),
            location: `composition "${compName}"`,
            fixable: false,
            data: payload,
          });
        }

        seqClock += dur;
      }
    }

    return issues;
  },
});
