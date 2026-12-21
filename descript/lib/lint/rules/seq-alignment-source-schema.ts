/**
 * Rule: seq-alignment-source-schema (assertion)
 *
 * A combined sequence ref's `voiceover.metadata.alignmentSource` must be in
 * Descript's native schema: contiguous `{offset, duration, sceneId, tauId}`
 * time intervals partitioning combined time, with sceneId ∈ sequenceScenes and
 * tauId ∈ that scene's taus.
 *
 * This structure is NOT advisory. "Shorten word gaps" reverse-attribution
 * binary-searches it and passes sceneId/tauId straight to getTrackData with
 * no validation — a wrong-schema entry (e.g. the `{index, offset: 0,
 * mediaRefId}` shape this tool used to write) or a dangling id throws
 * `"a: no track for id"`, which escalates to a whole-editor crash when the
 * comp carries `features.shorten_word_gaps`. Root-caused 2026-07-10 in
 * "122 roundtrip-lab"; see docs/validity-and-drift.md ("Parallel structures").
 *
 * Fix: rebuildSequenceAlignment — writeSequenceAlignment regenerates the
 * structure with buildAlignmentSource (correct schema). preserveCompText
 * keeps comp-level paragraph formatting intact; the alignmentSource rewrite
 * doesn't need comp text touched.
 */

import { defineRule, type Issue } from "../types.js";
import type { Tau } from "../../types.js";
import type { Edit } from "../../store/types.js";
import { asSeqRefId, type SeqRefId } from "../../id-types.js";

interface NativeEntry {
  offset?: unknown;
  duration?: unknown;
  sceneId?: unknown;
  tauId?: unknown;
}

const EPS = 0.01; // seconds of tolerated gap/overlap between adjacent entries

export interface SeqAlignmentSourceSchemaPayload {
  sequenceMediaRefId: SeqRefId;
}

export const seqAlignmentSourceSchemaRule = defineRule({
  name: "seq-alignment-source-schema",
  description:
    "Combined ref alignmentSource must be native {offset, duration, sceneId, tauId} intervals with resolvable ids — wrong schema crashes Shorten word gaps.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  check({ doc }) {
    const issues: Issue<"seq-alignment-source-schema">[] = [];
    const scenes = doc.sequenceScenes ?? [];
    const sceneById = new Map(scenes.map((s) => [s.id, s]));
    const tauIdsByScene = new Map(
      scenes.map((s) => [s.id, new Set((s.timeline?.superTau?.taus ?? []).map((t: Tau) => t.id))]),
    );

    for (const ref of doc.mediaLibrary?.mediaRefs ?? []) {
      const trackSceneIds = ref.audio?.trackSceneIds;
      if (!trackSceneIds || trackSceneIds.length === 0) continue; // not a combined ref
      const meta = ref.voiceover?.metadata;
      if (!meta) continue;
      const src = meta.alignmentSource as NativeEntry[] | undefined;
      const loc = `combined ref ${ref.id.slice(0, 8)}`;
      const flag = (message: string) =>
        issues.push({
          rule: "seq-alignment-source-schema",
          severity: "error",
          message,
          location: loc,
          fixable: true,
          data: { sequenceMediaRefId: asSeqRefId(ref.id) }, // a ref with trackSceneIds is a sequence's
        });

      if (!src || src.length === 0) {
        if ((meta.alignment ?? []).length > 0) flag("alignmentSource missing/empty on a combined ref with words");
        continue;
      }

      let badSchema = 0;
      let danglingIds = 0;
      let discontinuities = 0;
      let prevEnd: number | null = null;
      for (const e of src) {
        const native =
          typeof e.offset === "number" &&
          typeof e.duration === "number" &&
          typeof e.sceneId === "string" &&
          typeof e.tauId === "string";
        if (!native) {
          badSchema++;
          continue;
        }
        const sceneId = e.sceneId as string;
        const tauId = e.tauId as string;
        if (!sceneById.has(sceneId) || !tauIdsByScene.get(sceneId)?.has(tauId)) danglingIds++;
        const offset = e.offset as number;
        if (prevEnd !== null && Math.abs(offset - prevEnd) > EPS) discontinuities++;
        prevEnd = offset + (e.duration as number);
      }
      if (badSchema > 0) flag(`${badSchema}/${src.length} alignmentSource entries are not native {offset, duration, sceneId, tauId} schema`);
      if (danglingIds > 0) flag(`${danglingIds}/${src.length} alignmentSource entries reference unknown sceneId/tauId`);
      if (discontinuities > 0) flag(`${discontinuities} gaps/overlaps between adjacent alignmentSource intervals (> ${EPS}s)`);
    }
    return issues;
  },

  fix(_project, issues) {
    const edits: Edit[] = [];
    const seen = new Set<string>();
    for (const issue of issues) {
      const { sequenceMediaRefId } = issue.data;
      if (seen.has(sequenceMediaRefId)) continue; // one rebuild per sequence regardless of issue count
      seen.add(sequenceMediaRefId);
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId, preserveCompText: true });
    }
    return edits;
  },
});
