/**
 * Card layers, and the one walk that finds all of them.
 *
 * Each card boundary carries the video layers visible during that card:
 * `….timeline.cards.components[].layers[]`, each `{id, effects, sourceSceneId, …}`. Descript's
 * document validator rejects a document in which two card layers share an `id` —
 * `[initial-invalid-document] DocumentInvalidError: Multiple cardLayer objects with the same id` —
 * and, like duplicate effect ids (lib/effects.ts), that bricks editing across the whole project
 * behind the generic "There was an error changing the text" toast. See docs/descript-errors.md.
 *
 * Copying a composition is where they come from: until 2026-09-26 `applyCopyComposition`
 * reminted card component ids and the effects inside the layers, but not the layer ids.
 */

import type { CardBoundaryComponent, Composition, DescriptDocument, SequenceScene } from "./types.js";

export interface CardLayerLike {
  id?: string;
  /** The scene this layer belongs to — for a card's own picture layer, the composition itself. */
  sourceSceneId?: string;
  /** The track scene whose picture the layer shows. */
  sequenceSceneId?: string;
  isHidden?: boolean;
}

/** Visit every card layer in `node` (any `cards.components[].layers[]`), in document order. */
export function eachCardLayer(
  node: unknown,
  path: string,
  visit: (layer: CardLayerLike, path: string) => void,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => eachCardLayer(v, `${path}[${i}]`, visit));
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const components = k === "cards" && v && typeof v === "object" ? (v as { components?: unknown }).components : undefined;
    if (Array.isArray(components)) {
      components.forEach((c, ci) => {
        const layers = (c as { layers?: unknown } | null)?.layers;
        if (!Array.isArray(layers)) return;
        layers.forEach((l, li) => {
          if (l && typeof l === "object") visit(l as CardLayerLike, `${path}.cards.components[${ci}].layers[${li}]`);
        });
      });
      continue;
    }
    eachCardLayer(v, `${path}.${k}`, visit);
  }
}

/** The track scenes that carry a picture, by id — what a card layer's `sequenceSceneId` may
 *  legitimately point at. */
export function videoSceneIndex(doc: DescriptDocument): Map<string, SequenceScene> {
  const out = new Map<string, SequenceScene>();
  for (const s of doc.sequenceScenes ?? []) if (s.videoMetadata) out.set(s.id, s);
  return out;
}

/**
 * Why a VIDEO composition's card shows no picture, or `null` when it does.
 *
 * Descript renders a card's picture through a layer whose `sourceSceneId` is the composition
 * itself and whose `sequenceSceneId` names a track scene with `videoMetadata`. A card with no
 * such layer — none at all (a CLI-minted `layers: []`), one still naming the composition it
 * was copied from, one pointing at an audio-only or missing scene, or only hidden ones — is a
 * scene with no video that has to be re-picked by hand in the UI.
 */
export function cardVideoSourceProblem(
  comp: Composition,
  card: CardBoundaryComponent,
  videoScenes: Map<string, SequenceScene>,
): string | null {
  const layers = card.layers ?? [];
  if (layers.length === 0) return "no picture layer";
  const visible = layers.filter((l) => !l.isHidden);
  if (visible.length === 0) return `all ${layers.length} layer(s) hidden`;
  const selfSourced = visible.filter((l) => l.sourceSceneId === comp.id);
  if (selfSourced.length === 0) {
    const foreign = [...new Set(visible.map((l) => l.sourceSceneId))].map((id) => (id ?? "?").slice(0, 8));
    return `layer sourced from another scene (${foreign.join(", ")}) instead of this composition`;
  }
  if (selfSourced.some((l) => videoScenes.has(l.sequenceSceneId))) return null;
  const targets = [...new Set(selfSourced.map((l) => l.sequenceSceneId))].map((id) => (id ?? "?").slice(0, 8));
  return `layer shows scene ${targets.join(", ")}, which has no video`;
}

/** Card-layer ids appearing more than once in `doc`, with every path that carries them. */
export function findDuplicateCardLayerIds(doc: unknown): { id: string; paths: string[] }[] {
  const seen = new Map<string, string[]>();
  eachCardLayer(doc, "doc", (layer, path) => {
    if (!layer.id) return;
    const at = seen.get(layer.id);
    if (at) at.push(path);
    else seen.set(layer.id, [path]);
  });
  return [...seen.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([id, paths]) => ({ id, paths }));
}
