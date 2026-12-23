/**
 * markers-cards.ts — the edits on what is anchored to a composition's clips: its markers, the
 * picture of its cards, the order of either.
 *
 *   in      a composition, and components by id or by the clip they go on
 *   out     the components as asked, in the app's order
 *   not     keeping them on their words when clips change (anchors.ts); pinned layers (pins.ts)
 */
import { isMarkerComponent, type CardBoundaryComponent, type MarkerComponent } from "../../types.js";
import { videoCardLayer } from "../../script-convert.js";
import { refLookup } from "../../app-clips.js";
import { clipIndex, findOrderViolations } from "../../component-order.js";
import { cardVideoSourceProblem, videoSceneIndex } from "../../card-layers.js";
import { anchoredComponents, restoreComponentOrder } from "../anchors.js";
import { makeMarker } from "../make.js";
import type { Handler } from "../apply-context.js";

/**
 * Replace a composition's whole marker set.
 *
 * Non-marker components on the noAudioTrack are KEPT (nothing else is known to live
 * there today, but dropping unknown components because this operation does not
 * understand them is how a feature nobody tested silently disappears).
 *
 * Tiebreakers restart at build's 0.003 and step by 0.001 — Descript's component-order
 * validator treats an exact (tau, location, offset, tiebreaker) tie as unorderable and
 * raises DocumentInvalidError, and two headings CAN legitimately land on one tau.
 */
export const setMarkers: Handler<"setMarkers"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkers: composition ${edit.compositionId} not found`);
  const live = new Set((comp.timeline?.superTau?.taus ?? []).map((t) => t.id));
  const orphan = edit.markers.filter((m) => !live.has(m.tauId));
  if (orphan.length > 0) {
    throw new Error(
      `setMarkers: ${orphan.length} marker(s) anchored to tau(s) not in composition ${edit.compositionId} — re-dump and rebuild the heading file`,
    );
  }
  const track = comp.timeline?.noAudioTrack;
  if (!track) throw new Error(`setMarkers: composition ${edit.compositionId} has no noAudioTrack`);
  const kept = (track.components ?? []).filter((c) => !isMarkerComponent(c));
  const had = new Map((track.components ?? []).filter(isMarkerComponent).map((c) => [c.id, c]));
  let tiebreaker = 0.003;
  const fresh: MarkerComponent[] = edit.markers.map((m) => {
    const old = m.id === undefined ? undefined : had.get(m.id);
    if (m.id !== undefined && !old) throw new Error(`setMarkers: marker ${m.id} not in composition "${comp.name}"`);
    const made = old ? { ...old, text: m.text, sortTiebreaker: tiebreaker } : makeMarker(m.tauId, m.text, tiebreaker, ids.fresh());
    tiebreaker += 0.001;
    return { ...made, tauAnchor: { tauId: m.tauId, location: m.location ?? 0 } };
  });
  track.components = [...kept, ...fresh];
};

/**
 * Relabel heading markers. Text-only: `tauAnchor`, `sortTiebreaker` and every other
 * component field are left alone, so Descript's component-order validator sees exactly
 * the ordering it saw before (a tie there is a DocumentInvalidError — see the
 * tiebreaker note in addComposition).
 */
export const setMarkerTexts: Handler<"setMarkerTexts"> = (ctx, edit) => {
  const { doc } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkerTexts: composition ${edit.compositionId} not found`);
  const byId = new Map(edit.texts.map((t) => [t.id, t]));
  let hit = 0;
  for (const c of comp.timeline?.noAudioTrack?.components ?? []) {
    if (!isMarkerComponent(c)) continue;
    const next = byId.get(c.id);
    if (next == null) continue;
    if (next.from !== undefined && next.from !== c.text) throw new Error(`setMarkerTexts: the heading is "${c.text}" now, not "${next.from}"`);
    c.text = next.text;
    hit++;
  }
  if (hit !== byId.size) {
    throw new Error(`setMarkerTexts: matched ${hit} of ${byId.size} marker id(s) in composition ${edit.compositionId}`);
  }
};

export const setMarkerAnchors: Handler<"setMarkerAnchors"> = (ctx, edit) => {
  const { doc } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setMarkerAnchors: composition ${edit.compositionId} not found`);
  const live = new Set((comp.timeline?.superTau?.taus ?? []).map((t) => t.id));
  const markers = new Map(anchoredComponents(comp.timeline).map((m) => [m.id, m]));
  for (const a of edit.anchors) {
    const m = markers.get(a.markerId);
    if (!m) throw new Error(`setMarkerAnchors: marker ${a.markerId} not in composition "${comp.name}"`);
    if (!live.has(a.tauId)) throw new Error(`setMarkerAnchors: tau ${a.tauId} not in composition "${comp.name}"`);
    m.tauAnchor = { tauId: a.tauId, location: a.location };
    if (a.tie !== undefined) m.sortTiebreaker = a.tie;
  }
  restoreComponentOrder(comp, refLookup(doc));
};

/**
 * Put one anchor track back into Descript's component order — the comp-components-unordered
 * fix. `restoreComponentOrder` is the same pass the re-anchor batch ends with, so a repaired
 * document and a freshly edited one agree on what "ordered" means. Anchors are untouched:
 * cards and markers are paired by anchor tau (never by index), so sorting the two tracks
 * independently keeps them paired.
 */
export const sortCompositionComponents: Handler<"sortCompositionComponents"> = (ctx, edit) => {
  const { doc } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`sortCompositionComponents: composition ${edit.compositionId} not found`);
  const track = comp.timeline?.[edit.track];
  if (!track) throw new Error(`sortCompositionComponents: composition "${comp.name}" has no ${edit.track} track`);
  restoreComponentOrder(comp, refLookup(doc), [edit.track]);
  const still = findOrderViolations(track.components, clipIndex(comp, refLookup(doc)));
  if (still.length > 0) {
    const v = still[0];
    throw new Error(
      `sortCompositionComponents: "${comp.name}" ${edit.track} still unordered at [${v.index - 1}→${v.index}] ` +
        `(tau ${v.prev.idx} loc ${v.prev.loc} off ${v.prev.off} tb ${v.prev.tb} vs tau ${v.cur.idx} loc ${v.cur.loc} off ${v.cur.off} tb ${v.cur.tb})`,
    );
  }
};

/**
 * Give a video composition's card a picture sourced from the composition itself (see
 * cardVideoSourceProblem for the ways a card ends up without one). Least surgery first: a
 * visible layer that already shows a video scene but names another composition is re-pointed
 * (the pre-2026-09-26 copy bug — keeps the UI's framing effects), a self-sourced layer aimed at
 * a scene with no video is re-targeted, and only a card with nothing usable gets a fresh
 * full-frame layer. Random ids are fine: this runs on the server-side `lint --fix` path only.
 */
export const setVideoCardSource: Handler<"setVideoCardSource"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`setVideoCardSource: composition ${edit.compositionId} not found`);
  const card = (comp.timeline?.cards?.components ?? []).find((c) => (c as CardBoundaryComponent).id === edit.cardId) as
    | CardBoundaryComponent
    | undefined;
  if (!card) throw new Error(`setVideoCardSource: card ${edit.cardId} not in composition "${comp.name}"`);
  const videoScenes = videoSceneIndex(doc);
  const scene = videoScenes.get(edit.sequenceSceneId);
  if (!scene) throw new Error(`setVideoCardSource: scene ${edit.sequenceSceneId} is not a video scene`);

  const layers = (card.layers ??= []);
  const visible = layers.filter((l) => !l.isHidden);
  const foreign = visible.find((l) => l.sourceSceneId !== comp.id && videoScenes.has(l.sequenceSceneId));
  const misaimed = visible.find((l) => l.sourceSceneId === comp.id && !videoScenes.has(l.sequenceSceneId));
  if (foreign) {
    foreign.sourceSceneId = comp.id;
  } else if (misaimed) {
    misaimed.sequenceSceneId = scene.id;
  } else {
    layers.push(videoCardLayer(comp.id, scene.id, { source: scene.videoMetadata, canvas: comp.videoMetadata, mintId: ids.fresh }));
  }
  const still = cardVideoSourceProblem(comp, card, videoScenes);
  if (still) throw new Error(`setVideoCardSource: card ${edit.cardId} still has ${still}`);
};
