/**
 * pinned-scenes.ts — which pin scenes (the clips of a layer) something still plays.
 *
 *   in      the document
 *   out     ids of pin scenes
 *   owns    who can play one: a pin of any scene, and a card layer that shows it
 *   not     removing them
 */
import type { DescriptDocument, PinComponent, SceneBase } from "./types.js";
import { eachCardLayer } from "./card-layers.js";
import { ALL_SCENES, documentScenes } from "./doc-scenes.js";

/** The pin scenes a scene plays, by its `pins` track, and the ones those play in turn. */
export function pinnedSceneIds(doc: DescriptDocument, scene: SceneBase): Set<string> {
  const ids = new Set<string>();
  const queue: SceneBase[] = [scene];
  for (let s = queue.pop(); s; s = queue.pop()) {
    for (const c of s.timeline.pins?.components ?? []) {
      const id = (c as PinComponent).sceneId as string | undefined;
      if (!id || ids.has(id)) continue;
      ids.add(id);
      const pinned = (doc.pinScenes ?? []).find((p) => p.id === id);
      if (pinned) queue.push(pinned);
    }
  }
  return ids;
}

/** Those of these pin scenes that nothing plays, the scenes `leaving` names no longer counted. */
export function unplayedPinScenes(doc: DescriptDocument, ids: Iterable<string>, leaving?: string): Set<string> {
  const there = new Set((doc.pinScenes ?? []).map((p) => p.id));
  const gone = new Set([...ids].filter((id) => there.has(id)));
  if (gone.size === 0) return gone;
  const keep = (id: string | undefined) => {
    const pin = id && gone.has(id) ? doc.pinScenes?.find((p) => p.id === id) : undefined;
    if (!pin) return;
    for (const played of [pin.id, ...pinnedSceneIds(doc, pin)]) gone.delete(played);
  };
  for (const { scene } of documentScenes(doc, ALL_SCENES)) {
    if (scene.id === leaving || gone.has(scene.id)) continue;
    for (const id of pinnedSceneIds(doc, scene)) keep(id);
    eachCardLayer(scene, "", (layer) => keep(layer.sourceSceneId)); // a card can show a layer's scene
  }
  return gone;
}

/** The pin scenes that nothing plays once composition `compositionId` is gone. One another
 *  composition plays stays: copies made before 2026-12-22 play their original's layers. */
export function layersOnlyOn(doc: DescriptDocument, compositionId: string): Set<string> {
  const target = (doc.compositions ?? []).find((c) => c.id === compositionId);
  return target ? unplayedPinScenes(doc, pinnedSceneIds(doc, target), compositionId) : new Set();
}
