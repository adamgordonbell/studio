/**
 * doc-references.ts — where a Descript document declares an object with an id, and where it names
 * one: the app's own table, as data.
 *
 *   in      a document, or a part of one, and the declaration of its shape
 *   out     every id in it, declared (`entity`) or named (`ref`), with the object that holds it
 *   owns    the table; which tracks of a timeline the app's table leaves out
 *   not     what a repeated or dangling id means (lib/app-validate.ts), how ids are made
 *           (lib/doc-ids.ts)
 *
 * Printed from the app's compiled declarations (646736 over the document schema 395486 `xr`; web
 * build 157.0.13, see lib/app-validate.ts).
 *
 * PURE: imports nothing.
 */

/** The id the app writes on the legacy voiceover track of every scene: a literal, not an object's
 *  own id. */
export const LEGACY_TRACK_ID = "temp:vo-meta-track";

/** Where an object has its id. */
export interface EntityDecl { kind: "entity"; type: string; sharedOk: boolean; except?: string }
/** Where an object names another. */
export interface RefDecl { kind: "ref"; types: string[]; weak: boolean; except?: string }
export type Decl =
  | EntityDecl
  | RefDecl
  | { kind: "object"; fields: [string, Decl][] }
  | { kind: "array"; item: Decl }
  | { kind: "record"; value: Decl }
  | { kind: "byType"; on: string; absent?: string; of: Record<string, Decl> };

const entity = (type: string): Decl => ({ kind: "entity", type, sharedOk: false });
/** An id the app lets several objects share (its `allowLegacyDuplicateIds`). */
const sharedId = (type: string): EntityDecl => ({ kind: "entity", type, sharedOk: true });
const ref = (...types: string[]): Decl => ({ kind: "ref", types, weak: false });
/** A reference that may dangle; one that resolves must still name an object of the right type. */
const weakRef = (...types: string[]): Decl => ({ kind: "ref", types, weak: true });
const obj = (fields: Record<string, Decl>): Decl => ({ kind: "object", fields: Object.entries(fields) });
const list = (item: Decl): Decl => ({ kind: "array", item });

const EFFECT = obj({ id: sharedId("effect") });
const CARD_EFFECT = obj({ id: sharedId("effect"), definitionId: weakRef("customEffect") });
const FADES = obj({ headTransitionEffect: EFFECT, tailTransitionEffect: EFFECT });
const TEXT = obj({ attributes: list(obj({ attribute: { kind: "byType", on: "name", of: { highlight: obj({ value: ref("highlighter") }) } } })) });
const ANCHOR = obj({ tauId: ref("tau") });
const CONTINUITY = obj({ mediaRefId: weakRef("mediaReference") });
const words = (speaker: Decl): Decl => list(obj({ speaker: obj({ speakerId: speaker }) }));

const TAU = obj({
  id: entity("tau"),
  audioSegment: obj({
    mediaRefId: ref("mediaReference"),
    audioFades: FADES,
    videoFades: FADES,
    effects: list(EFFECT),
    multicamSceneId: ref("sequenceTrack"),
  }),
  text: TEXT,
  defaultSpeaker: obj({ speakerId: ref("speaker") }),
  overdubInfo: obj({ leadingContinuity: CONTINUITY, trailingContinuity: CONTINUITY }),
  replacedContentSceneId: ref("restorableTrack"),
  aiSpeechVideoTracks: list(obj({ pinId: weakRef("pinComponent"), sourceSequenceTrackId: weakRef("sequenceTrack") })),
  visual: obj({ filterToSpeakerId: weakRef("speaker") }),
});

const TIMELINE_FIELDS = {
  id: sharedId("timeline"),
  superTau: obj({ id: sharedId("superTau"), taus: list(TAU), effects: list(EFFECT) }),
  noAudioTrack: obj({
    id: sharedId("componentList"),
    components: list({
      kind: "byType",
      on: "type",
      of: {
        markerComponent: obj({ id: entity("marker"), tauAnchor: ANCHOR }),
        inlineNoteComponent: obj({ id: entity("inlineNote"), tauAnchor: ANCHOR, attrText: TEXT }),
      },
    }),
  }),
  pins: obj({
    id: sharedId("componentList"),
    components: list(
      obj({
        id: entity("pinComponent"),
        tauAnchor: ANCHOR,
        sceneId: ref("pinTrack"),
        endAnchor: { kind: "byType", on: "type", of: { cardBoundary: obj({ cardBoundaryId: ref("card") }) } },
      }),
    ),
  }),
  cards: obj({
    id: sharedId("componentList"),
    components: list(
      obj({
        id: entity("card"),
        tauAnchor: ANCHOR,
        layers: list(
          obj({
            effects: list(CARD_EFFECT),
            id: entity("cardLayer"),
            sourceSceneId: ref("composition", "pinTrack"),
            sequenceSceneId: ref("sequenceTrack"),
            textProperties: obj({ fontMediaRefId: ref("mediaReference") }),
            avatarId: ref("avatar"),
          }),
        ),
        layoutInfo: obj({ smartFillableLayerIds: list(ref("cardLayer")) }),
        videoFades: FADES,
        effects: list(CARD_EFFECT),
      }),
    ),
  }),
  layerOrder: list({ kind: "ref", types: ["pinComponent"], weak: false, except: "script" }),
};
/** The two tracks the app's table leaves out: it checks no id on them. A writer must know them. */
const UNCHECKED_TRACK = (except?: string): Decl =>
  obj({ id: { ...sharedId("componentList"), except }, components: list(obj({ id: sharedId("component"), tauAnchor: ANCHOR })) });
const TIMELINE = obj(TIMELINE_FIELDS);
const WHOLE_TIMELINE = obj({ ...TIMELINE_FIELDS, cues: UNCHECKED_TRACK(), LEGACY_voiceoverMetadataTrack: UNCHECKED_TRACK(LEGACY_TRACK_ID) });

const scene = (timeline: Decl, type: string, more: Record<string, Decl> = {}): Decl =>
  obj({
    effects: list(EFFECT),
    storyboardCues: list(
      obj({
        id: sharedId("storyboardCue"),
        anchor: obj({ layerId: ref("cardLayer") }),
        keyframes: list(obj({ id: sharedId("cueKeyframe") })),
      }),
    ),
    timeline,
    ...more,
    id: entity(type),
  });

/** A folder tree: `leaves` are the item types it may hold besides folders. */
function folder(leaves: Record<string, Decl>): Decl {
  const items: Extract<Decl, { kind: "byType" }> = { kind: "byType", on: "type", of: { ...leaves } };
  const tree = obj({ id: entity("folder"), items: list(items) });
  items.of.folder = tree;
  return tree;
}
const COMP_ITEM = { composition: obj({ id: ref("composition") }) };
const MEDIA_ITEM = { media_reference: obj({ id: ref("mediaReference", "fileReference") }) };

const scenesOf = (timeline: Decl) => ({
  compositions: scene(timeline, "composition", {
    fileMetadata: obj({ artworkRefId: weakRef("mediaReference") }),
    translation: obj({
      sourceCompositionId: weakRef("composition"),
      translationSegments: list(
        obj({
          speakerRef: obj({ speakerId: weakRef("speaker") }),
          originalSpeakerRef: obj({ speakerId: weakRef("speaker") }),
          audio: CONTINUITY,
          video: CONTINUITY,
        }),
      ),
      originalAlignment: words(weakRef("speaker")),
    }),
  }),
  transcripts: scene(timeline, "transcript", { transcriptVoiceoverRefId: ref("mediaReference") }),
  pinScenes: scene(timeline, "pinTrack", {
    headTransition: obj({ effect: EFFECT }),
    tailTransition: obj({ effect: EFFECT }),
    presetAnimations: list(obj({ id: entity("presetAnimation") })),
    linkGroupId: sharedId("linkGroup"),
  }),
  sequenceScenes: scene(timeline, "sequenceTrack"),
  restorableScenes: scene(timeline, "restorableTrack"),
});

const documentOf = (scenes: Record<string, Decl>): Decl => obj({
  mediaLibrary: obj({
    mediaRefs: list({
      kind: "byType",
      on: "type",
      absent: "media",
      of: {
        file: obj({ id: entity("fileReference") }),
        media: obj({
          id: entity("mediaReference"),
          audio: obj({
            defaultVoiceId: ref("speaker"),
            trackSceneIds: list(ref("sequenceTrack")),
            LEGACY_perChannelRefs: list(weakRef("mediaReference")),
            diarizationWizardResult: list(obj({ speakerId: weakRef("speaker") })),
            analyses: obj({ bleedV2: list(obj({ words: words(ref("speaker")) })) }),
            roomtoneRefId: ref("mediaReference"),
          }),
          voiceover: obj({
            metadata: obj({
              alignment: words(ref("speaker")),
              alignmentSource: list(
                obj({
                  sceneId: weakRef("composition", "transcript", "pinTrack", "sequenceTrack", "restorableTrack"),
                  tauId: weakRef("tau"),
                }),
              ),
            }),
          }),
          generativeMedia: obj({
            inputMediaRefIds: obj({ image: list(weakRef("mediaReference")), video: list(weakRef("mediaReference")) }),
          }),
          printLeadingContinuity: CONTINUITY,
          printTrailingContinuity: CONTINUITY,
        }),
      },
    }),
  }),
  rootFolder: folder({ ...COMP_ITEM, ...MEDIA_ITEM }),
  rootCompositionFolder: folder(COMP_ITEM),
  rootMediaFileFolder: folder(MEDIA_ITEM),
  ...Object.fromEntries(Object.entries(scenes).map(([k, d]) => [k, list(d)])),
  highlighters: list(obj({ id: entity("highlighter") })),
  voices: list(
    obj({
      id: entity("speaker"),
      avatar: obj({
        id: entity("avatar"),
        imageMediaRefId: ref("mediaReference"),
        generations: { kind: "record", value: obj({ mediaRefId: ref("mediaReference") }) },
      }),
    }),
  ),
  effectDefinitions: list(obj({ id: entity("customEffect") })),
  settings: obj({
    defaultFolders: obj(
      Object.fromEntries(
        ["projectFiles", "sequences", "overdubs", "recordings", "stockMedia", "aiAssets", "brandMedia", "savedKeyframes"].map((k) => [k, ref("folder")]),
      ),
    ),
  }),
});

/** The app's table. */
export const APP_DOCUMENT = documentOf(scenesOf(TIMELINE));
/** The app's table with the two tracks it leaves out: every id there is, for code that writes. */
export const WHOLE_DOCUMENT = documentOf(scenesOf(WHOLE_TIMELINE));

/** `decl` is the declaration of the id at `holder[key]`; `path` is live: copy it to keep it. */
export type IdVisitor = (decl: EntityDecl | RefDecl, id: string, holder: Record<string | number, unknown>, key: string | number, path: readonly (string | number)[]) => void;

/** Visit every id under `value`, declared or named, in the order of the table. */
export function walkIds(root: Decl, value: unknown, visit: IdVisitor): void {
  const path: (string | number)[] = [];
  const walk = (decl: Decl, value: unknown, holder: Record<string | number, unknown>, key: string | number): void => {
    switch (decl.kind) {
      case "entity":
      case "ref":
        if (typeof value === "string" && value !== decl.except) visit(decl, value, holder, key, path);
        return;
      case "object": {
        if (!value || typeof value !== "object") return;
        const o = value as Record<string, unknown>;
        for (const [k, d] of decl.fields) {
          const v = o[k];
          if (v === undefined) continue;
          path.push(k);
          walk(d, v, o, k);
          path.pop();
        }
        return;
      }
      case "array":
        if (!Array.isArray(value)) return;
        for (let i = 0; i < value.length; i++) {
          path.push(i);
          walk(decl.item, value[i], value as unknown as Record<number, unknown>, i);
          path.pop();
        }
        return;
      case "record":
        if (!value || typeof value !== "object") return;
        for (const [k, v] of Object.entries(value)) {
          path.push(k);
          walk(decl.value, v, value as Record<string, unknown>, k);
          path.pop();
        }
        return;
      case "byType": {
        if (!value || typeof value !== "object") return;
        const type = (value as Record<string, unknown>)[decl.on] ?? decl.absent;
        const d = typeof type === "string" && Object.hasOwn(decl.of, type) ? decl.of[type] : undefined;
        if (d) walk(d, value, holder, key);
        return;
      }
    }
  };
  walk(root, value, {}, "");
}

/** The same declaration with only the places that declare an object, or undefined when it has
 *  none: a walk for ids in use need not read every word of every recording for its speaker. */
export function entitiesOnly(decl: Decl): Decl | undefined {
  const done = new Map<Decl, Decl | undefined>();
  const prune = (d: Decl): Decl | undefined => {
    if (done.has(d)) return done.get(d);
    switch (d.kind) {
      case "entity": return d;
      case "ref": return undefined;
      case "object": {
        const out: Decl = { kind: "object", fields: [] };
        done.set(d, out); // a folder holds folders
        for (const [k, x] of d.fields) {
          const kept = prune(x);
          if (kept) out.fields.push([k, kept]);
        }
        if (out.fields.length === 0) done.set(d, undefined);
        return done.get(d);
      }
      case "array": {
        const item = prune(d.item);
        return item && { kind: "array", item };
      }
      case "record": {
        const value = prune(d.value);
        return value && { kind: "record", value };
      }
      case "byType": {
        const of = Object.fromEntries(Object.entries(d.of).flatMap(([k, x]) => { const kept = prune(x); return kept ? [[k, kept]] : []; }));
        return Object.keys(of).length > 0 ? { ...d, of } : undefined;
      }
    }
  };
  return prune(decl);
}

/** The places of the app's table that declare an id. */
export const APP_IDS: Decl = entitiesOnly(APP_DOCUMENT) ?? APP_DOCUMENT;
