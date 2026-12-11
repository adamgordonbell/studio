/**
 * Rule: doc-duplicate-scene-id (assertion)
 *
 * The id-keyed objects everything else points at — compositions, track scenes
 * (`sequenceScenes`), transcripts and media refs — must each carry a unique id across the
 * document. Card layers name scenes by `sourceSceneId`/`sequenceSceneId`, taus name media by
 * `mediaRefId`, folders list compositions by id, and every one of those lookups takes the
 * first match, so a duplicate silently routes edits and pictures to the wrong object.
 *
 * Companion to doc-duplicate-effect-id / doc-duplicate-card-layer-id (the two positions
 * Descript is known to reject outright) and tau-id-unique. A generic "every {id} object"
 * sweep was considered and rejected: a real video project's document legitimately
 * shares one `LEGACY_voiceoverMetadataTrack.id` across all its scenes and repeats ids in
 * folder `items[]` (references), so such a rule would need data-driven exclusions rather
 * than a documented invariant.
 *
 * No fix: re-idding a scene or ref means remapping every reference to it — a deliberate repair.
 */

import { defineRule, type Issue } from "../types.js";
import type { DescriptDocument } from "../../types.js";

function idBearers(doc: DescriptDocument): { label: string; id: string | undefined }[] {
  const out: { label: string; id: string | undefined }[] = [];
  (doc.compositions ?? []).forEach((c, i) => out.push({ label: `compositions[${i}] "${c.name ?? "?"}"`, id: c.id }));
  (doc.sequenceScenes ?? []).forEach((s, i) =>
    out.push({ label: `sequenceScenes[${i}] "${s.name ?? "?"}"`, id: s.id }),
  );
  (doc.transcripts ?? []).forEach((t, i) => out.push({ label: `transcripts[${i}]`, id: t.id }));
  (doc.mediaLibrary?.mediaRefs ?? []).forEach((m, i) => out.push({ label: `mediaRefs[${i}]`, id: m.id }));
  return out;
}

export interface DocDuplicateSceneIdPayload {
  id: string;
  first: string;
  second: string;
}

export const docDuplicateSceneIdRule = defineRule({
  name: "doc-duplicate-scene-id",
  description:
    "Compositions, track scenes, transcripts and media refs must have unique ids — layers, taus and folders look them up by id and take the first match.",
  class: "assertion",
  autoFix: false,

  check({ doc }) {
    const issues: Issue<"doc-duplicate-scene-id">[] = [];
    const seen = new Map<string, string>();
    for (const { label, id } of idBearers(doc)) {
      if (!id) continue;
      const first = seen.get(id);
      if (first === undefined) {
        seen.set(id, label);
        continue;
      }
      issues.push({
        rule: "doc-duplicate-scene-id",
        severity: "error",
        message: `id ${id.slice(0, 8)} used by both ${first} and ${label} — references to it resolve to whichever comes first`,
        location: label,
        fixable: false,
        data: { id, first, second: label },
      });
    }
    return issues;
  },
});
