/**
 * compositions.ts — the edits on whole compositions: add, copy, delete, take features off.
 *
 *   in      a composition's name or id, or the clips, markers and cards of a new one
 *   out     the document with it added or gone, its layers' scenes and its folder entry with it
 *   owns    what belongs to a composition and comes and goes with it
 *   not     its clips once it is there (clips.ts)
 */
import { plainOf } from "../../plain.js";
import type { Tau, Composition, CardBoundaryComponent, MarkerComponent, PinScene } from "../../types.js";
import { fillVideoCardLayers, defaultVideoScene } from "../../script-convert.js";
import { invalidateAlignment } from "../../doc-helpers.js";
import { copyName } from "../../copy-composition-edits.js";
import { requireComposition } from "../../pick-comp.js";
import { documentScenes } from "../../doc-scenes.js";
import { layersOnlyOn, pinnedSceneIds } from "../../pinned-scenes.js";
import { eachCardLayer } from "../../card-layers.js";
import { buildSpecText } from "../clip-text.js";
import { makeCard, makeComposition, makeMarker, makeTau, makeTextTau } from "../make.js";
import type { Handler } from "../apply-context.js";

export const addComposition: Handler<"addComposition"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const project = ctx.project();
  const existingNames = new Set((doc.compositions || []).map(c => c.name));
  if (existingNames.has(edit.name)) {
    throw new Error(`addComposition: composition "${edit.name}" already exists`);
  }

  const taus: Tau[] = edit.specs.map((spec) => {
    // Text-only tau (script clip or unmatched narration) — no audioSegment
    if (spec.duration === undefined || spec.offset === undefined) {
      return makeTextTau({
        id: ids.fresh(),
        text: spec.text ?? "\n",
        isBlocked: spec.isBlocked,
        isScriptClip: spec.isScriptClip,
        speakerId: spec.defaultSpeakerId,
      });
    }

    const text = buildSpecText(project, spec);

    return makeTau({
      text,
      mediaRefId: spec.mediaRefId,
      offset: spec.offset,
      duration: spec.duration,
      speed: spec.speed,
      gain: spec.gain,
      suppressAutoMerge: spec.suppressAutoMerge,
    });
  });

  // Build card boundary components
  const cardComponents: CardBoundaryComponent[] = [];
  const cardTauIds = new Set<string>();

  // Card boundaries at specific tau indices (from markers/headings).
  // Strictly increasing sortTiebreaker, same as markers below: Descript's
  // component-order validator treats an exact (tau, location, offset,
  // tiebreaker) tie as unorderable → DocumentInvalidError. Distinct taus at
  // build time can COLLAPSE onto one tau later (silence-trim reanchor
  // end-fallback), and only the tiebreaker keeps them orderable then.
  if (edit.cardBoundaries) {
    let cardTiebreaker = 0.002;
    for (const cb of edit.cardBoundaries) {
      const idx = Math.min(cb.tauIndex, taus.length - 1);
      if (idx >= 0 && !cardTauIds.has(taus[idx].id)) {
        cardTauIds.add(taus[idx].id);
        cardComponents.push(makeCard(taus[idx].id, cardTiebreaker, ids.fresh));
        cardTiebreaker += 0.001;
      }
    }
  }

  // Ensure card at start (Descript requires >= 1 per composition)
  if (edit.addCardBoundary && taus.length > 0 && !cardTauIds.has(taus[0].id)) {
    cardComponents.unshift(makeCard(taus[0].id, 0.001, ids.fresh));
  }

  // Build marker components with strictly increasing sortTiebreaker.
  // Descript requires components on the same tau to have distinct tiebreakers
  // (see 76768.js lines 209-213: bumps tiebreaker when <= previous).
  const markerComponents: MarkerComponent[] = [];
  if (edit.markers) {
    let markerTiebreaker = 0.003;
    for (const ms of edit.markers) {
      const idx = Math.min(ms.tauIndex, taus.length - 1);
      if (idx >= 0) {
        markerComponents.push(makeMarker(taus[idx].id, ms.text, markerTiebreaker, ids.fresh()));
        markerTiebreaker += 0.001;
      }
    }
  }

  const videoMetadata = edit.videoMetadata;

  const composition = makeComposition({
    name: edit.name,
    taus,
    markers: markerComponents,
    cards: cardComponents,
    videoMetadata,
    mint: ids.fresh,
  });

  // A video composition renders picture only through its cards' layers; without them
  // Descript plays the audio over black. Point every card at the camera's track scene.
  if (videoMetadata) {
    const scene = (edit.sequenceSceneId ? (doc.sequenceScenes ?? []).find((s) => s.id === edit.sequenceSceneId) : undefined) ?? defaultVideoScene(doc);
    const sceneId = edit.sequenceSceneId ?? scene?.id;
    if (sceneId) fillVideoCardLayers(composition, sceneId, { source: scene?.videoMetadata, mintId: ids.fresh });
  }

  doc.compositions = doc.compositions || [];
  doc.compositions.push(composition);

  // Register in folder for sidebar visibility
  if (edit.registerInFolder && doc.rootCompositionFolder) {
    doc.rootCompositionFolder.items = doc.rootCompositionFolder.items || [];
    doc.rootCompositionFolder.items.push({ id: composition.id, type: "composition" });
  }

  invalidateAlignment(doc);
  ctx.stale();
};

export const copyComposition: Handler<"copyComposition"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const compositions = doc.compositions || [];

  const source = requireComposition(compositions, edit.sourceCompositionName);

  const newName = edit.newName || copyName(source);

  // Deep clone. On the share path `source` is an immer draft Proxy — structuredClone can't
  // clone a Proxy, so `plainOf` first. On the clone path
  // `source` is already plain and this is a no-op.
  const plain = <T extends object>(v: T): T => structuredClone(plainOf(v));
  const copy: Composition = plain(source);
  copy.name = newName;

  // The layers pinned to it come too, each its own scene: a copy that played the original's
  // scenes would change with them, and lose them when the original goes.
  const layers: PinScene[] = [];
  for (const id of pinnedSceneIds(doc, source)) {
    const layer = (doc.pinScenes ?? []).find((s) => s.id === id);
    if (layer) layers.push(plain(layer));
  }
  ids.renewCopy([copy], layers);
  if (layers.length > 0) (doc.pinScenes ??= []).push(...layers);

  // Add to document
  doc.compositions = doc.compositions || [];
  doc.compositions.push(copy);

  // Register in folder for sidebar visibility
  if (doc.rootCompositionFolder) {
    doc.rootCompositionFolder.items = doc.rootCompositionFolder.items || [];
    doc.rootCompositionFolder.items.push({ id: copy.id, type: "composition" });
  }

  invalidateAlignment(doc);
  ctx.stale();
};

function dropFolderEntry(folder: unknown, id: string): void {
  const f = folder as { items?: { id?: string; type?: string }[] } | undefined;
  if (!Array.isArray(f?.items)) return;
  if (f.items.some((it) => it.id === id)) f.items = f.items.filter((it) => it.id !== id);
  for (const it of f.items) dropFolderEntry(it, id);
}

export const deleteComposition: Handler<"deleteComposition"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  if (!doc.compositions || doc.compositions.length === 0) {
    throw new Error("deleteComposition: no compositions in document");
  }

  const target = edit.compositionId
    ? doc.compositions.find(c => c.id === edit.compositionId)
    : doc.compositions.find(c => c.name === edit.compositionName);
  if (!target) {
    throw new Error(
      `deleteComposition: not found (${edit.compositionId ?? edit.compositionName})`,
    );
  }

  const gone = layersOnlyOn(doc, target.id);
  doc.compositions = doc.compositions.filter(c => c.id !== target.id);
  if (gone.size > 0) doc.pinScenes = doc.pinScenes!.filter((s) => !gone.has(s.id));
  // Copies made before 2026-09-26 have card layers that name the composition they were copied from.
  // Such a layer is its own composition's; the track scene it shows stays as it was.
  for (const { scene } of documentScenes(doc, ["composition", "pin"])) {
    eachCardLayer(scene, "", (layer) => { if (layer.sourceSceneId === target.id) layer.sourceSceneId = scene.id; });
  }

  // Drop the folder entry, in whichever folder it is: an entry naming no composition is a
  // reference to nothing, which the app rejects.
  for (const root of [doc.rootFolder, doc.rootCompositionFolder]) dropFolderEntry(root, target.id);
  ids.reread();

  invalidateAlignment(doc);
  ctx.stale();
};

export const removeCompositionFeatures: Handler<"removeCompositionFeatures"> = (ctx, edit) => {
  const { doc } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) {
    throw new Error(`removeCompositionFeatures: composition ${edit.compositionId} not found`);
  }
  const features = comp.features;
  if (!features) return;
  for (const f of edit.features) delete features[f];
  if (Object.keys(features).length === 0) delete comp.features;
};
