/**
 * Rule: tau-trim-candidate (suspicion; doc-only)
 *
 * Surfaces EXTERNAL word-trim candidates as advisory findings — the
 * findings-only vehicle for editorial micro-trims (the draft2-edited parity
 * W-list on a real episode). Candidates live in a sidecar JSON next to the labels:
 *
 *   .labels/trim-candidates-<slug>.json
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

import { asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import fs from "node:fs";
import path from "node:path";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import { tauCompStarts } from "../../coordinate-clock.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const LABELS_DIR = ".labels";
const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

interface Candidate {
  text: string;
  srcStart: number;
  srcEnd: number;
  mediaRefId?: string;
}
interface CandidateFile {
  projectId?: string;
  comp?: string;
  candidates: Candidate[];
}

function loadCandidateFiles(): CandidateFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(LABELS_DIR).filter((n) => n.startsWith("trim-candidates-") && n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: CandidateFile[] = [];
  for (const n of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(LABELS_DIR, n), "utf8"));
      if (Array.isArray(parsed?.candidates)) out.push(parsed);
    } catch {
      /* unreadable file — skip */
    }
  }
  return out;
}

export type TauTrimCandidatePayload = {
  compName: string;
  compTime: number;
  text: string;
} & SeqSpan;

export const tauTrimCandidateRule = defineRule({
  name: "tau-trim-candidate",
  description:
    "External editorial word-trim candidate (sidecar .labels/trim-candidates-*.json) — an advisory finding with a jump target, nothing pre-applied. Act on it or ignore it; a candidate already trimmed out of the comp stops appearing. Never auto-fixed.",
  class: "suspicion",

  check({ doc }) {
    const issues: Issue<"tau-trim-candidate">[] = [];
    const files = loadCandidateFiles().filter(
      (f) => !f.projectId || !doc.projectId || f.projectId === doc.projectId,
    );
    if (files.length === 0) return issues;

    const comps: Composition[] = doc.compositions ?? [];
    for (const comp of comps) {
      const compName = comp.name ?? "?";
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      const audioTaus = taus.filter((t) => t.audioSegment?.mediaRefId);
      if (audioTaus.length < MIN_AUDIO_TAUS) continue;
      const starts = tauCompStarts(taus);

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
          const a = taus[i].audioSegment!;
          const compTime = starts[i] + (mid - a.offset) / (a.speed || 1);
          issues.push({
            rule: "tau-trim-candidate",
            severity: "warn",
            message: `${mss(compTime)}: trim candidate "${cand.text}" (${(cand.srcEnd - cand.srcStart).toFixed(2)}s) — optional editorial cut`,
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
