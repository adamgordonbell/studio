/**
 * duplicate-clip-ids.ts — clips that share an id, each given one of its own.
 *
 *   in      a document, changed in place
 *   out     what was renamed, and where
 *   owns    who keeps the id: the first clip of it, and what stands on that
 *   not     when to do it (lib/mend.ts, cli/fix-dup-tau-ids.ts)
 */
import { idsInUse, uniqueId } from "./doc-ids.js";
import { ALL_SCENES, documentScenes, sceneLabel } from "./doc-scenes.js";
import type { DescriptDocument, TauAnchor } from "./types.js";

/** Give every clip whose id an earlier clip has an id of its own, in place, in scenes of every
 *  kind. Where the scene is left with no clip of the old id, the markers, cards and pins it
 *  anchored to that clip follow it; where the first copy is in the same scene, they stay with it. */
export function remintDuplicateTauIds(doc: DescriptDocument): { old: string; new: string; where: string }[] {
  const scenes = documentScenes(doc, ALL_SCENES);
  const seen = new Map<string, string>(); // id → where first seen
  const taken = idsInUse(doc);
  const renames: { old: string; new: string; where: string }[] = [];
  for (const s of scenes) {
    const { taus } = s;
    const label = sceneLabel(s);
    const moved = new Map<string, string>();
    for (let i = 0; i < taus.length; i++) {
      const id = taus[i].id;
      if (!id) continue;
      const firstAt = seen.get(id);
      if (firstAt === undefined) {
        seen.set(id, `${label}[${i}]`);
        continue;
      }
      const fresh = uniqueId(id + "|dedup" + renames.length, taken);
      renames.push({ old: id, new: fresh, where: `${label}[${i}] (first copy at ${firstAt} keeps the id)` });
      taus[i].id = fresh;
      if (!moved.has(id)) moved.set(id, fresh);
    }
    if (moved.size === 0) continue;
    for (const t of taus) moved.delete(t.id);
    for (const track of Object.values(s.scene.timeline) as { components?: { tauAnchor?: TauAnchor }[] }[]) {
      if (!Array.isArray(track?.components)) continue;
      for (const c of track.components) {
        const { tauAnchor } = c;
        const to = tauAnchor && moved.get(tauAnchor.tauId);
        if (to) tauAnchor.tauId = to;
      }
    }
  }
  return renames;
}
