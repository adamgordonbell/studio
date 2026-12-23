/**
 * make.ts — the document objects we write, whole: a clip, a track, a marker, a card, a pinned
 * layer, a composition. A field forgotten in a literal is a document the app refuses.
 *
 *   in      the values that vary, and `mint`, which gives an id for a tag
 *   out     a new plain object, in no document yet
 *   owns    which fields each object has, and what they are when nothing was asked for
 *   not     the document or the project; where an id comes from (seeded where the client applies
 *           the edit too, random in a build); whether an anchor or a source exists
 *
 * The shapes are the app's own: docs/document-format.md, and for a pinned layer
 * test/fixtures/music-layer/app-made-layer.slim.json.
 */
// No node:* import: the FST client bundles this module.
import { zero, type RecDur, type RefT } from "../clock-types.js";
import { uuid } from "../doc-ids.js";
import { renderFormattedWords } from "../text/formatted-word.js";
import type { CardBoundaryComponent, Composition, Effect, FormattedWord, MarkerComponent, PinComponent, PinScene, Tau, Timeline, TrackComponent, TimedTau } from "../types.js";

/** Gives the id of the part a tag names; `DocIds.fresh` ignores the tag. */
export type Mint = (tag: string) => string;

export interface MakeTauOpts<C extends RefT = RefT> {
  text: string;
  mediaRefId?: string;
  /** On the clock of what it plays, which the clip then carries. */
  offset?: C;
  duration: number;
  gain?: number;
  speed?: number;
  suppressAutoMerge?: boolean;
  isScriptClip?: boolean;
  effects?: Effect[];
}

/** A clip that plays a span of a recording or a sequence (or silence, without `mediaRefId`). */
export function makeTau<C extends RefT = RefT>(opts: MakeTauOpts<C>): TimedTau<Tau<C>> {
  return {
    id: uuid(),
    text: { string: opts.text, attributes: [] },
    ignoreAlignment: false,
    isBlocked: false,
    isScriptClip: opts.isScriptClip ?? false,
    audioSegment: {
      offset: opts.offset ?? zero<C>(),
      duration: opts.duration,
      gain: opts.gain ?? 1,
      speed: opts.speed ?? 1,
      suppressAutoMerge: opts.suppressAutoMerge ?? false,
      effects: opts.effects ?? [],
      ...(opts.mediaRefId ? { mediaRefId: opts.mediaRefId } : {}),
    },
  };
}

/** The clip that plays `words`: its text, offset and duration are theirs. */
export function formattedWordsToTau(
  words: FormattedWord<RefT>[],
  mediaRefId: string,
  opts?: { blocked?: boolean; suppressAutoMerge?: boolean },
): Tau {
  const text = renderFormattedWords(words);
  const tau = makeTau({
    text,
    mediaRefId,
    offset: words[0].startTime,
    duration: words[words.length - 1].endTime - words[0].startTime,
    suppressAutoMerge: opts?.suppressAutoMerge ?? false,
  });
  if (opts?.blocked) tau.isBlocked = true;
  return tau;
}

/** A clip with text and no media: a script clip, or narration not recorded yet. */
export function makeTextTau(o: { id: string; text: string; isBlocked?: boolean; isScriptClip?: boolean; speakerId?: string }): Tau {
  return {
    id: o.id,
    text: { string: o.text, attributes: [] },
    ignoreAlignment: false,
    isBlocked: o.isBlocked ?? false,
    isScriptClip: o.isScriptClip ?? false,
    ...(o.speakerId ? { defaultSpeaker: { speakerId: o.speakerId } } : {}),
  };
}

export function makeTrack(type: string, components?: TrackComponent["components"], id: string = uuid()): TrackComponent {
  return { type, id, components: components ?? [] };
}

/** A timeline that plays `taus`. `cues: false` leaves the cue track out, as the app does for a
 *  dropped music file. */
function makeTimeline(taus: Tau[], mint: Mint, o: { markers?: MarkerComponent[]; cards?: CardBoundaryComponent[]; cues?: boolean } = {}): Timeline {
  return {
    id: mint("timeline"),
    superTau: { id: mint("supertau"), type: "superTau", taus, effects: [], gain: 1, pan: 0 },
    noAudioTrack: makeTrack("noAudioTrack", o.markers, mint("noAudioTrack")),
    LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
    pins: makeTrack("pinsTrack", [], mint("pins")),
    ...(o.cues === false ? {} : { cues: makeTrack("cueTrack", [], mint("cues")) }),
    cards: makeTrack("cardTrack", o.cards, mint("cards")),
  };
}

/** A composition that plays `taus`. The app wants a card on its first clip: the caller's to give. */
export function makeComposition(o: {
  name: string;
  taus: Tau[];
  markers?: MarkerComponent[];
  cards?: CardBoundaryComponent[];
  videoMetadata?: Composition["videoMetadata"];
  mint: Mint;
}): Composition {
  return {
    id: o.mint("composition"),
    name: o.name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    suppressRoomtone: false,
    type: "composition",
    changedSinceLastPublish: false,
    isVideo: !!o.videoMetadata,
    ...(o.videoMetadata ? { videoMetadata: o.videoMetadata } : {}),
    timeline: makeTimeline(o.taus, o.mint, { markers: o.markers, cards: o.cards }),
  };
}

/** A heading on the start of a clip. */
export function makeMarker(tauId: string, text: string, sortTiebreaker: number, id: string): MarkerComponent {
  return {
    type: "markerComponent",
    id,
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId, location: 0 },
    sortTiebreaker,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    text,
  };
}

/** A card (the start of a scene) on the start of a clip, with no layers. */
export function makeCard(tauId: string, sortTiebreaker: number, mint: Mint): CardBoundaryComponent {
  return {
    type: "cardBoundaryComponent",
    id: mint("card"),
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId, location: 0 },
    sortTiebreaker,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    layers: [],
    effects: [],
    videoFades: {
      fadeInDuration: -0.4,
      headCurve: "ease-in-and-out",
      headTransitionEffect: {
        type: "com.descript.smartTransition",
        id: mint("trans"),
        keyframes: [{ offset: 0, value: [1] }],
        isDisabled: false,
      },
    },
  };
}

/** The scene a pinned layer plays: one clip, its sound mixed by the values given. */
export function makePinScene(o: {
  name: string;
  tau: Tau;
  videoMetadata?: Composition["videoMetadata"];
  gain?: number;
  pan?: number;
  suppressRoomtone?: boolean;
  cues?: boolean;
  mint: Mint;
}): PinScene {
  return {
    name: o.name,
    ...(o.videoMetadata ? { videoMetadata: { ...o.videoMetadata } } : {}),
    gain: o.gain ?? 1,
    pan: o.pan ?? 0,
    isMuted: false,
    isSoloed: false,
    timeline: makeTimeline([o.tau], o.mint, { cues: o.cues }),
    effects: [],
    suppressRoomtone: o.suppressRoomtone ?? false,
    id: o.mint("scene"),
    type: "pin",
  };
}

/** What puts a pinned scene on a composition's timeline: at a place in a clip's text, plus a nudge
 *  in seconds. Without `endAnchor` it runs for the scene's own length. */
export function makePin(o: {
  sceneId: string;
  tauId: string;
  location?: number;
  nudge?: RecDur;
  endAnchor?: PinComponent["endAnchor"];
  id: string;
}): PinComponent {
  return {
    type: "sceneComponent",
    id: o.id,
    offsetFromBaseTime: o.nudge ?? 0,
    offsetFromAnchor: 0,
    tauAnchor: { tauId: o.tauId, location: o.location ?? 0 },
    sortTiebreaker: 1,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
    sceneId: o.sceneId,
    ...(o.endAnchor ? { endAnchor: o.endAnchor } : {}),
  };
}
