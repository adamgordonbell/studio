/**
 * Rule: comp-video-card-no-source (assertion)
 *
 * Every card of a VIDEO composition (`isVideo`) must have at least one visible layer whose
 * `sourceSceneId` is the composition itself and whose `sequenceSceneId` names a track scene
 * with `videoMetadata`. That layer is how Descript renders the card's picture; without it the
 * card is a scene with no video that plays sound over black and has to be re-picked by hand
 * in the UI — 22 times over on a real video project (2026-09-26).
 *
 * WHERE THEY COME FROM.
 *   - `layers: []` — every CLI card builder minted bare cards, and the start card healed on
 *     each applyEdits did too (fixed the same day; the rule catches what was committed before).
 *   - a copy of a composition: `applyCopyComposition` left `sourceSceneId` on the SOURCE
 *     composition until 2026-09-26, so every scene of the copy lost its picture.
 *   - a layer aimed at a scene that later lost its video (`set-video --off`), or only hidden ones.
 *
 * FIX (setVideoCardSource): re-point a foreign-sourced layer, re-target a mis-aimed one, or add
 * a full-frame layer showing the scene the composition's other cards use (else the project's
 * default video scene). Not fixable when the project has no video scene at all.
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import type { CardBoundaryComponent, Composition, SequenceScene } from "../../types.js";
import { cardVideoSourceProblem, videoSceneIndex } from "../../card-layers.js";
import { defaultVideoScene } from "../../script-convert.js";

/** The scene the composition's healthy cards already show, if they agree on one. */
function sceneUsedByComp(comp: Composition, videoScenes: Map<string, SequenceScene>): string | undefined {
  const used = new Set<string>();
  for (const c of comp.timeline?.cards?.components ?? []) {
    for (const l of (c as CardBoundaryComponent).layers ?? []) {
      if (!l.isHidden && l.sourceSceneId === comp.id && videoScenes.has(l.sequenceSceneId)) used.add(l.sequenceSceneId);
    }
  }
  return used.size === 1 ? [...used][0] : undefined;
}

export interface CompVideoCardNoSourcePayload {
  compositionId: string;
  cardId: string;
  /** The scene to point the card at; absent when the project has none (not fixable). */
  sequenceSceneId: string | undefined;
}

export const compVideoCardNoSourceRule = defineRule({
  name: "comp-video-card-no-source",
  description:
    "Every card of a video composition needs a visible layer sourced from the composition and showing a scene with video — otherwise Descript renders the scene with no picture. Fix re-points a copied layer or adds a full-frame one.",
  class: "assertion",

  check({ doc }) {
    const issues: Issue<"comp-video-card-no-source">[] = [];
    const videoScenes = videoSceneIndex(doc);
    const fallback = defaultVideoScene(doc)?.id;
    for (const comp of doc.compositions ?? []) {
      if (!comp.isVideo) continue;
      const cards = comp.timeline?.cards?.components ?? [];
      const preferred = sceneUsedByComp(comp, videoScenes) ?? fallback;
      cards.forEach((c, i) => {
        const card = c as CardBoundaryComponent;
        if (card.type !== "cardBoundaryComponent") return;
        const problem = cardVideoSourceProblem(comp, card, videoScenes);
        if (!problem) return;
        issues.push({
          rule: "comp-video-card-no-source",
          severity: "error",
          message:
            `composition "${comp.name ?? "?"}" card ${i} (${(card.id ?? "?").slice(0, 8)}): ${problem} — ` +
            `Descript shows this scene with no video` +
            (preferred ? "" : "; no video scene in the project to fix it with"),
          location: `composition "${comp.name ?? "?"}" cards[${i}]`,
          fixable: !!preferred,
          data: { compositionId: comp.id, cardId: card.id, sequenceSceneId: preferred },
        });
      });
    }
    return issues;
  },

  fix(_project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      const { compositionId, cardId, sequenceSceneId } = issue.data;
      if (!issue.fixable || !sequenceSceneId) continue; // fixable is set exactly when there is a scene
      edits.push({ type: "setVideoCardSource", compositionId, cardId, sequenceSceneId });
    }
    return edits;
  },
});
