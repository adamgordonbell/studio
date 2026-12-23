/**
 * pins.ts — the edits that lay a pinned layer on a composition: addAudioPin, addMusicLayer.
 *
 *   in      a clip to anchor it to, a media span, how it sounds
 *   out     a pinned scene that plays the span, and the component that places it, in order
 *   owns    the ids of a layer (seeded, so the same edit twice is refused), and what the app puts
 *           on each kind of layer
 *   not     the composition's own clips
 */
import type { Tau, Composition, DescriptDocument, PinScene, PinComponent, TrackComponent } from "../../types.js";
import { invalidateAlignment } from "../../doc-helpers.js";
import { refLookup } from "../../app-clips.js";
import { clipIndex, findOrderViolations } from "../../component-order.js";
import { deterministicId } from "../../doc-ids.js";
import { restoreComponentOrder } from "../anchors.js";
import { mediaWords, spanText } from "../clip-text.js";
import { renderFormattedWords } from "../../text/formatted-word.js";
import { sliceFormattedWords } from "../../text/resolve-formatted-words.js";
import { makePin, makePinScene, makeTrack } from "../make.js";
import type { Handler } from "../apply-context.js";
import type { Edit } from "../types.js";

/**
 * Add an audio-only pinned layer. MIRRORS THE APP, field for field:
 *
 *   - the pin scene: the shape of the app-made scenes in two real
 *     projects — `{name, videoMetadata?, gain, pan, isMuted,
 *     isSoloed, timeline:{superTau + the five anchor tracks}, effects:[], suppressRoomtone, id,
 *     type:"pin"}` — with gain/pan/mute/videoMetadata copied from the anchor composition the way
 *     the app's insert does (chunk-5007/57164.js `sU` → 31526.js `HG`). Effects are NOT copied:
 *     copying the composition's effect objects would duplicate their ids (doc-duplicate-effect-id).
 *   - the clip: a media tau (3566.js `L8` audioSegment) with `channels: "audio"` — the flag that
 *     makes a clip of a video file audio-only (`WF`: `channels !== "audio"` is the video test).
 *     Its text is the alignment slice for the span (the app's sequence-as-pin path copies real
 *     taus with their text, 88023.js), so the tau pairs under `lJ` if pin scenes are checked.
 *   - the component: the app-made `sceneComponent` on the composition's `pins` track, anchored at
 *     `location: 0` of the tau, `offsetFromBaseTime: 0`, no `endAnchor` (the layer runs for the
 *     scene's own length, as `sU` inserts it), `sortTiebreaker: 1` then the shared component-order
 *     pass so the pins track stays in Descript's order. No `layerOrder` is written: the app-made
 *     compositions with pins carry none (the default order applies).
 *   - the scene goes in `doc.pinScenes` only — no folder registration (98313.js `je` returns early
 *     for a Pin).
 *
 * Every id is seeded off (anchor tau, ref, span): the same edit re-applied mints the
 * same scene id, which is refused — the guard against laying the donor twice.
 */
export const addAudioPin: Handler<"addAudioPin"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const project = ctx.project();
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`addAudioPin: composition ${edit.compositionId} not found`);
  const anchor = comp.timeline.superTau.taus.find((t) => t.id === edit.anchorTauId);
  if (!anchor) throw new Error(`addAudioPin: anchor tau ${edit.anchorTauId} is not in composition "${comp.name}"`);
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === edit.mediaRefId);
  if (!ref) throw new Error(`addAudioPin: mediaRef ${edit.mediaRefId} not found`);
  if (!ref.audio) throw new Error(`addAudioPin: mediaRef ${edit.mediaRefId} has no audio`);
  if (!(edit.duration > 0) || !(edit.offset >= 0)) throw new Error(`addAudioPin: bad span ${edit.offset}+${edit.duration}`);
  if (edit.offset + edit.duration > ref.audio.duration + 1e-3) {
    throw new Error(
      `addAudioPin: span ${edit.offset.toFixed(3)}–${(edit.offset + edit.duration).toFixed(3)} runs past the media (${ref.audio.duration.toFixed(3)} s)`,
    );
  }

  const seed = `${edit.anchorTauId}|audio-pin|${edit.mediaRefId}|${edit.offset.toFixed(4)}|${edit.duration.toFixed(4)}`;
  const id = (tag: string) => ids.mint(seed + "|" + tag);
  if (ids.has(deterministicId(seed + "|scene"))) {
    throw new Error(`addAudioPin: this pin already exists (same anchor, media and span) — applied once already?`);
  }

  // Text = the alignment slice for the span, rendered like any tau text; a span with no words
  // gets the app's single-space default (3566/39203 SPACE), which pairs with an empty slice.
  const text = spanText(mediaWords(project, edit.mediaRefId), edit.offset, edit.duration);

  const fade = edit.fade ?? 0;
  const tau: Tau = {
    id: id("tau"),
    text: { string: text, attributes: [] },
    audioSegment: {
      mediaRefId: edit.mediaRefId,
      offset: edit.offset,
      duration: edit.duration,
      gain: edit.gain ?? 1,
      suppressAutoMerge: false,
      speed: 1,
      effects: [],
      channels: "audio",
      ...(fade > 0 ? { audioFades: { fadeInDuration: -fade, fadeInShape: 0, fadeOutDuration: -fade, fadeOutShape: 0 } } : {}),
    },
    ignoreAlignment: false,
    isBlocked: false,
    isScriptClip: false,
  };

  const scene = makePinScene({
    name: edit.name ?? ref.displayName ?? ref.name ?? "New Pin",
    tau,
    videoMetadata: comp.videoMetadata,
    gain: comp.gain,
    pan: comp.pan,
    suppressRoomtone: comp.suppressRoomtone,
    mint: id,
  });
  const component = makePin({ sceneId: scene.id, tauId: anchor.id, id: id("component") });

  insertPin(doc, comp, scene, component, () => makeTrack("pinsTrack", [], id("comp-pins")), "addAudioPin");
};

/** Shared tail of the pin edits: push the component onto the composition's pins track, put the
 *  track back in Descript's order, refuse if it still isn't, and register the scene. */
function insertPin(
  doc: DescriptDocument,
  comp: Composition,
  scene: PinScene,
  component: PinComponent,
  makePinsTrack: () => TrackComponent,
  label: string,
): void {
  const pins = (comp.timeline.pins ??= makePinsTrack());
  (pins.components ??= []).push(component);
  restoreComponentOrder(comp, refLookup(doc), ["pins"]);
  const still = findOrderViolations(pins.components, clipIndex(comp, refLookup(doc)));
  if (still.length > 0) throw new Error(`${label}: pins track of "${comp.name}" is unordered after insert (index ${still[0].index})`);
  (doc.pinScenes ??= []).push(scene);
  invalidateAlignment(doc);
}

/**
 * A music layer, field for field as today's app writes a WAV dropped on the timeline (2026-10-23,
 * test/fixtures/music-layer/app-made-layer.slim.json):
 *
 *   - scene: `{name, gain:1, pan:0, isMuted, isSoloed, timeline:{id, superTau(ONE tau),
 *     noAudioTrack, LEGACY_voiceoverMetadataTrack(temp:vo-meta-track), pins, cards}, effects:[],
 *     suppressRoomtone:false, id, type:"pin"}` — no cues track, no channels flag on the clip
 *     (a WAV has no picture). `videoMetadata` is copied from the composition when it has one, the
 *     addAudioPin rule (the captured comp was audio-only, so the capture can't confirm or refute it).
 *   - clip: `{id, text:{string:"", attributes:[]}, audioSegment:{mediaRefId, offset, duration, gain,
 *     suppressAutoMerge:false, speed:1, effects:[volume?], audioFades?:{fadeInDuration,
 *     fadeOutDuration}}, ignoreAlignment:false, isBlocked:false}`. Fades are POSITIVE seconds with
 *     no shape fields; the text is the ref's alignment slice, "" when it has none (music).
 *   - volume automation: `{id, type:"volume", isDisabled:false, keyframes:[{offset, value}]}` —
 *     offset = seconds of the RECORDING (the clip's offset plus the time into the clip; the edit's
 *     own keyframes count from the clip's start), value = linear multiplier.
 *   - component: `sceneComponent` anchored at `{tauId, location}` (character index) with the
 *     signed `offsetFromBaseTime` nudge and `endAnchor: endOfComposition`; sortTiebreaker comes
 *     from the shared component-order pass (the app writes a wall-clock value; ours must be
 *     deterministic).
 */
export const addMusicLayer: Handler<"addMusicLayer"> = (ctx, edit) => {
  const { doc, ids } = ctx;
  const project = ctx.project();
  const L = "addMusicLayer";
  const comp = (doc.compositions ?? []).find((c) => c.id === edit.compositionId);
  if (!comp) throw new Error(`${L}: composition ${edit.compositionId} not found`);
  const anchor = comp.timeline.superTau.taus.find((t) => t.id === edit.anchorTauId);
  if (!anchor) throw new Error(`${L}: anchor tau ${edit.anchorTauId} is not in composition "${comp.name}"`);
  const textLen = anchor.text?.string?.length ?? 0;
  if (!Number.isInteger(edit.location) || edit.location < 0 || edit.location > textLen) {
    throw new Error(`${L}: location ${edit.location} is not an integer caret in the anchor tau's text (0–${textLen})`);
  }
  if (!Number.isFinite(edit.offsetFromBaseTime)) throw new Error(`${L}: offsetFromBaseTime must be a number`);
  const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === edit.mediaRefId);
  if (!ref) throw new Error(`${L}: mediaRef ${edit.mediaRefId} not found`);
  if (!ref.audio) throw new Error(`${L}: mediaRef ${edit.mediaRefId} has no audio`);
  if (!(edit.duration > 0) || !(edit.offset >= 0)) throw new Error(`${L}: bad span ${edit.offset}+${edit.duration}`);
  if (edit.offset + edit.duration > ref.audio.duration + 1e-3) {
    throw new Error(`${L}: span ${edit.offset.toFixed(3)}–${(edit.offset + edit.duration).toFixed(3)} runs past the media (${ref.audio.duration.toFixed(3)} s)`);
  }
  const fadeIn = edit.fadeIn ?? 0, fadeOut = edit.fadeOut ?? 0;
  if (!(fadeIn >= 0) || !(fadeOut >= 0) || fadeIn + fadeOut > edit.duration + 1e-6) {
    throw new Error(`${L}: fades ${fadeIn}+${fadeOut} s don't fit the ${edit.duration.toFixed(3)} s clip`);
  }
  for (const k of edit.keyframes ?? []) {
    if (!(k.offset >= 0) || k.offset > edit.duration + 1e-6 || !(k.value >= 0)) {
      throw new Error(`${L}: keyframe {offset:${k.offset}, value:${k.value}} is outside the clip or negative`);
    }
  }

  const seed = musicLayerSeed(edit);
  const id = (tag: string) => ids.mint(seed + "|" + tag);
  if (ids.has(musicLayerSceneId(edit))) {
    throw new Error(`${L}: this layer already exists (same anchor, nudge, media and span) — applied once already?`);
  }

  // a music clip's text in the app is "" (test/fixtures/music-layer), not the blank of a spoken one
  const text = renderFormattedWords(sliceFormattedWords(mediaWords(project, edit.mediaRefId), edit.offset, edit.duration));

  const effects: unknown[] = [];
  if (edit.keyframes?.length) {
    const keyframes = [...edit.keyframes].sort((a, b) => a.offset - b.offset).map((k) => ({ offset: edit.offset + k.offset, value: k.value }));
    effects.push({ id: id("volume"), type: "volume", keyframes, isDisabled: false });
  }
  const tau = {
    id: id("tau"),
    text: { string: text, attributes: [] },
    audioSegment: {
      mediaRefId: edit.mediaRefId,
      offset: edit.offset,
      duration: edit.duration,
      gain: edit.gain ?? 1,
      suppressAutoMerge: false,
      speed: 1,
      effects,
      ...(fadeIn > 0 || fadeOut > 0 ? { audioFades: { fadeInDuration: fadeIn, fadeOutDuration: fadeOut } } : {}),
    },
    ignoreAlignment: false,
    isBlocked: false,
  } as unknown as Tau;

  const scene = makePinScene({
    name: edit.name ?? (ref.displayName ?? ref.name ?? "Music").replace(/\.[^.]+$/, ""),
    tau,
    videoMetadata: comp.videoMetadata,
    cues: false,
    mint: id,
  });
  const component = makePin({
    sceneId: scene.id,
    tauId: anchor.id,
    location: edit.location,
    nudge: edit.offsetFromBaseTime,
    endAnchor: { type: "endOfComposition" },
    id: id("component"),
  });

  insertPin(doc, comp, scene, component, () => makeTrack("pinsTrack", [], id("comp-pins")), L);
};

function musicLayerSeed(edit: Extract<Edit, { type: "addMusicLayer" }>): string {
  return `${edit.anchorTauId}|music|${edit.location}|${edit.offsetFromBaseTime.toFixed(4)}|${edit.mediaRefId}|${edit.offset.toFixed(4)}|${edit.duration.toFixed(4)}|${edit.seed ?? ""}`;
}

/** The PinScene id an `addMusicLayer` edit mints — for finding the layer it made. */
export function musicLayerSceneId(edit: Extract<Edit, { type: "addMusicLayer" }>): string {
  return deterministicId(musicLayerSeed(edit) + "|scene");
}
