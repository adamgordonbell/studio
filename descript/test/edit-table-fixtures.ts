/**
 * edit-table-fixtures.ts — small documents built by hand for test/edit-table.test.ts, and the id
 * walk its checks read. Each document is one the Descript app accepts (`appProblems` finds
 * nothing; the test asserts it) and holds one structure that no episode fixture has.
 *
 * All of them are the same twenty seconds: two speakers taking turns of five seconds, one word a
 * second, each word 0.6 s long and 0.2 s into its second. The two recordings run the full twenty
 * seconds, so a recording's clock and the sequence's agree until an edit moves something.
 */
import { asTrack, type RefT, type TrackT } from "../lib/clock-types.js";
import { makeTau, storeWords } from "../lib/doc-helpers.js";
import { videoCardLayer } from "../lib/script-convert.js";
import type { AlignmentWord, CardBoundaryComponent, Composition, DescriptDocument, MarkerComponent, MediaRef, PinComponent, PinScene, SequenceScene, Tau, Timeline, TrackComponent, Transcript, TrackTau } from "../lib/types.js";

// ─── The words ──────────────────────────────────────────────────────────────

interface Said {
  bare: string;
  text: string;
  start: number;
  end: number;
  speaker: string;
}

/** One word a second from `from`; the turn ends its paragraph. */
const turn = (speaker: string, from: number, line: string): Said[] =>
  line.split(" ").map((w, i, all) => ({
    bare: w.toLowerCase().replace(/\W/g, ""),
    text: w + (i === all.length - 1 ? "\n" : " "),
    start: from + i + 0.2,
    end: from + i + 0.8,
    speaker,
  }));

export const SAID: Said[] = [
  ...turn("v-host", 0, "Alpha bravo, charlie delta echo."),
  ...turn("v-guest", 5, "Foxtrot golf hotel, india juliet."),
  ...turn("v-host", 10, "Kilo lima mike, november oscar."),
  ...turn("v-guest", 15, "Papa quebec romeo, sierra tango."),
];
export const LENGTH = 20;
export const HOST = "rec-host";
export const GUEST = "rec-guest";
export const SEQ = "seq";
export const TWIN = "seq-twin";
export const MUSIC = "music";
export const NARRATOR = "rec-narrator";
export const NARRATION = "seq-narration";
export const CUT = "cut";

/** What the narrator says, on a recording of its own. */
const NARRATED: Said[] = Array.from({ length: LENGTH / 5 }, (_, i) => turn("v-narrator", i * 5, "Uniform victor, whiskey xray yankee.")).flat();

const heardOn = (ref: string): Said[] => ref === NARRATOR || ref === NARRATION ? NARRATED : SAID.filter((w) => (ref === HOST ? w.speaker === "v-host" : ref === GUEST ? w.speaker === "v-guest" : ref !== MUSIC));
/** The text of the words of `ref` that start in the span. */
const textOf = (ref: string, offset: number, duration: number): string =>
  heardOn(ref).filter((w) => w.start >= offset && w.start < offset + duration).map((w) => w.text).join("");
const alignmentOf = (ref: string): AlignmentWord[] =>
  heardOn(ref).map((w) => ({ word: w.bare, startTime: w.start, endTime: w.end, speaker: { speakerId: w.speaker } }));

// ─── The parts ──────────────────────────────────────────────────────────────

const clip = (id: string, ref: string, offset: number, duration: number, more: Partial<TrackTau> = {}): TrackTau =>
  ({ ...makeTau({ text: textOf(ref, offset, duration), mediaRefId: ref, offset: asTrack(offset), duration }), id, ...more });

export function timeline<C extends RefT>(id: string, taus: Tau<C>[], on: { markers?: MarkerComponent[]; pins?: PinComponent[]; cards?: CardBoundaryComponent[] } = {}): Timeline<C> {
  const list = (type: string, components: TrackComponent["components"] = []): TrackComponent => ({ type, id: `${id}-${type}`, components });
  return {
    id: `${id}-timeline`,
    superTau: { id: `${id}-supertau`, type: "superTau", taus, effects: [], gain: 1, pan: 0 },
    noAudioTrack: list("noAudioTrack", on.markers),
    LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
    pins: list("pinsTrack", on.pins),
    cues: list("cueTrack"),
    cards: list("cardTrack", on.cards),
  };
}

const anchored = (tauId: string, location: number, sortTiebreaker: number, offsetFromBaseTime = 0) =>
  ({ offsetFromBaseTime, offsetFromAnchor: 0, tauAnchor: { tauId, location }, sortTiebreaker, isBlocked: false, baseType: "trackComponent", shortName: "component" });
export const marker = (id: string, tauId: string, text: string, tiebreaker: number, location = 0): MarkerComponent =>
  ({ type: "markerComponent", id, ...anchored(tauId, location, tiebreaker), text });
const card = (id: string, tauId: string, tiebreaker: number): CardBoundaryComponent =>
  ({ type: "cardBoundaryComponent", id, ...anchored(tauId, 0, tiebreaker), layers: [], effects: [] });
export const pin = (id: string, tauId: string, sceneId: string, tiebreaker: number, location = 0, nudge = 0): PinComponent =>
  ({ type: "sceneComponent", id, ...anchored(tauId, location, tiebreaker, nudge), sceneId });

const mix = { gain: 1, pan: 0, isMuted: false, isSoloed: false, effects: [], suppressRoomtone: false };
const composition = (id: string, tl: Timeline): Composition => ({ ...mix, id, name: id, type: "composition", isVideo: false, timeline: tl });
export const pinScene = (id: string, tau: Tau): PinScene => ({ ...mix, id, name: id, type: "pin", timeline: timeline(id, [tau]) });
const SCENE_NAME: Record<string, string> = { [HOST]: "Host", [GUEST]: "Guest", [NARRATOR]: "Narration" };
const track = (id: string, ref: string, tauId: string): SequenceScene =>
  ({ ...mix, id, name: SCENE_NAME[ref], type: "sequence", includeTranscript: true, timeline: timeline(id, [clip(tauId, ref, 0, LENGTH)]) });
const transcript = (ref: string): Transcript =>
  ({ ...mix, id: `script-${ref}`, name: ref, type: "transcript", transcriptVoiceoverRefId: ref, timeline: timeline(`script-${ref}`, [clip(`script-${ref}-clip`, ref, 0, LENGTH)]) });
const recording = (id: string): MediaRef =>
  ({ id, displayName: `${id}.wav`, audio: { duration: LENGTH }, voiceover: { metadata: { alignment: alignmentOf(id) } } });

/** A sequence over the recordings (both speakers', if not said): its tracks, its combined ref and its
 *  combined transcript. The recordings take turns of five seconds. */
function addSequenceTo(doc: DescriptDocument, id: string, recordings: readonly string[] = [HOST, GUEST]): void {
  const scenes = recordings.map((ref) => `${id}-${ref.replace("rec-", "")}`);
  doc.sequenceScenes!.push(...scenes.map((scene, i) => track(scene, recordings[i], `${scene}-clip`)));
  doc.mediaLibrary.mediaRefs.push({
    id,
    displayName: id,
    audio: { duration: LENGTH, trackSceneIds: scenes },
    voiceover: {
      metadata: {
        alignment: alignmentOf(id),
        alignmentSource: [0, 1, 2, 3].map((i) => scenes[i % scenes.length]).map((sceneId, i) => ({ offset: i * 5, duration: 5, sceneId, tauId: `${sceneId}-clip` })),
      },
    },
  });
  const combined = transcript(id);
  // a roll-up ends its text at the last word, with no paragraph break
  combined.timeline.superTau.taus[0].text.string = textOf(id, 0, LENGTH).trimEnd();
  doc.transcripts.push(combined);
  (doc.rootMediaFileFolder!.items[0] as unknown as { items: unknown[] }).items.push({ id, type: "media_reference" });
  (doc.rootMediaFolder!.items as unknown[]).push(`script-${id}`);
}

/** A composition of the whole conversation but for 13–15 s, in four clips: a card and a marker on
 *  the first and the third. `refs` are what the clips cite, in order. */
const cutOf = (id: string, refs: readonly string[]): Composition => {
  const c = (n: number) => `${id}-${n}`;
  return composition(id, timeline(id, [
    clip(c(1), refs[0], 0, 5), clip(c(2), refs[1], 5, 5), clip(c(3), refs[2], 10, 3), clip(c(4), refs[3], 15, 5),
  ], {
    markers: [marker(`${id}-intro`, c(1), "Intro", 0.003), marker(`${id}-middle`, c(3), "Middle", 0.004)],
    cards: [card(`${id}-card-1`, c(1), 0.001), card(`${id}-card-2`, c(3), 0.002)],
  }));
};

// ─── The documents ──────────────────────────────────────────────────────────

/** Two speakers, one sequence, and a composition of it. */
function plain(cites: readonly string[] = [SEQ, SEQ, SEQ, SEQ]): DescriptDocument {
  const doc: DescriptDocument = {
    documentVersion: "153.0.1",
    projectId: "edit-table",
    isStoryboard: true,
    validity: { version: 3, isAlignmentValid: true },
    voices: [{ id: "v-host", name: "Host", type: "voice" }, { id: "v-guest", name: "Guest", type: "voice" }],
    highlighters: [{ id: "yellow", name: "Yellow", color: [255, 230, 0, 255] }],
    mediaLibrary: { mediaRefs: [recording(HOST), recording(GUEST), { id: MUSIC, displayName: "music.wav", audio: { duration: 60 } }] },
    sequenceScenes: [],
    transcripts: [transcript(HOST), transcript(GUEST)],
    pinScenes: [],
    restorableScenes: [],
    settings: { automaticallyLevelClips: true },
    compositions: [cutOf(CUT, cites)],
    rootFolder: { id: "root", name: "root", type: "folder", items: [] },
    rootCompositionFolder: { id: "root-comps", name: "Compositions", type: "folder", items: [{ id: CUT, type: "composition" }] },
    rootMediaFileFolder: {
      id: "root-files", name: "Files", type: "folder",
      items: [{ id: "sequences", name: "Sequences", type: "folder", items: [] } as never, ...[HOST, GUEST, MUSIC].map((id) => ({ id, type: "media_reference" }))],
    },
    rootMediaFolder: { id: "root-media", name: "Media", type: "folder", items: [`script-${HOST}`, `script-${GUEST}`] as never },
  };
  addSequenceTo(doc, SEQ);
  return doc;
}

export const compOf = (doc: DescriptDocument, id = CUT): Composition => doc.compositions.find((c) => c.id === id)!;
export const clipsOf = (doc: DescriptDocument, id = CUT): Tau[] => compOf(doc, id).timeline.superTau.taus;

/** Two layers on the third clip: one plays the sequence, the other the host's recording, nudged and
 *  ending at a card. */
function pinned(): DescriptDocument {
  const doc = plain();
  doc.pinScenes = [
    pinScene("layer-seq", clip("layer-seq-clip", SEQ, 16, 1)),
    pinScene("layer-rec", clip("layer-rec-clip", HOST, 10, 2)),
  ];
  const tl = compOf(doc).timeline as Timeline & { layerOrder?: string[] };
  tl.pins!.components = [
    pin("pin-seq", "cut-3", "layer-seq", 1),
    { ...pin("pin-rec", "cut-3", "layer-rec", 2, 5, 0.4), endAnchor: { type: "cardBoundary", cardBoundaryId: "cut-card-2" } },
  ];
  tl.layerOrder = ["pin-seq", "script", "pin-rec"];
  return doc;
}

/** The composition is filed in a folder inside the composition folder. */
function nestedFolder(): DescriptDocument {
  const doc = plain();
  doc.rootCompositionFolder!.items = [{ id: "drafts", name: "Drafts", type: "folder", items: [{ id: CUT, type: "composition" }] } as never];
  return doc;
}

/** Two sequences over the same two recordings, each with a composition. */
function twins(): DescriptDocument {
  const doc = plain();
  addSequenceTo(doc, TWIN);
  doc.compositions.push(cutOf("twin-cut", [TWIN, TWIN, TWIN, TWIN]));
  doc.rootCompositionFolder!.items.push({ id: "twin-cut", type: "composition" });
  return doc;
}

/** A narrated episode: the interview, and a sequence of the narrator alone. The composition goes from one to
 *  the other, playing the same seconds of both. Not in FIXTURES: two of the episode backups have this shape (112, 116),
 *  and what an edit does to it is the same as to `plain`. `voice` is the narrator's name in Descript. */
export function narrated(voice = "Narrator"): DescriptDocument {
  const doc = plain([NARRATION, SEQ, NARRATION, SEQ]);
  doc.voices!.push({ id: "v-narrator", name: voice, type: "voice" });
  doc.mediaLibrary.mediaRefs.push(recording(NARRATOR));
  doc.transcripts.push(transcript(NARRATOR));
  doc.rootMediaFileFolder!.items.push({ id: NARRATOR, type: "media_reference" });
  (doc.rootMediaFolder!.items as unknown[]).push(`script-${NARRATOR}`);
  addSequenceTo(doc, NARRATION, [NARRATOR]);
  const taus = clipsOf(doc);
  taus.push(...([[SEQ, 0, 5], [NARRATION, 5, 5], [NARRATION, 15, 5]] as const).map(([ref, at, len], i) => clip(`${CUT}-${i + 5}`, ref, at, len)));
  return doc;
}

/** Struck clips in a composition and in a layer, and a replaced clip kept to be restored. */
function struck(): DescriptDocument {
  const doc = plain();
  clipsOf(doc)[1].isBlocked = true;
  doc.pinScenes = [pinScene("layer", clip("layer-clip", SEQ, 16, 2, { isBlocked: true }))];
  compOf(doc).timeline.pins!.components = [pin("pin", "cut-4", "layer", 1)];
  doc.restorableScenes = [{ ...pinScene("replaced", clip("replaced-clip", HOST, 13, 2)), type: "restorable" }];
  return doc;
}

/** A video composition: three cards with picture layers and transitions, three markers (two on one
 *  clip), a highlighted clip with a volume effect, a cue, and the app's gap-shortening flag. */
function cards(): DescriptDocument {
  const doc = plain();
  const dims = { width: 1920, height: 1080, framerateNumerator: 30000, framerateDenominator: 1001 };
  const camera = doc.sequenceScenes![0];
  camera.videoMetadata = dims;
  for (const r of doc.mediaLibrary.mediaRefs) if (r.id === HOST || r.id === SEQ) r.video = { width: 1920, height: 1080 };
  const comp = compOf(doc);
  Object.assign(comp, { isVideo: true, videoMetadata: dims, features: { shorten_word_gaps: true } });
  comp.timeline.cards!.components = ["cut-1", "cut-2", "cut-3"].map((tauId, i) => {
    const id = `cut-card-${i + 1}`;
    return {
      ...card(id, tauId, 0.001 * (i + 1)),
      layers: [videoCardLayer(CUT, camera.id, { canvas: dims, mintId: (tag) => `${id}-${tag}` })],
      layoutInfo: { smartFillableLayerIds: [`${id}-layer`] },
      videoFades: { fadeInDuration: -0.4, headTransitionEffect: { type: "com.descript.smartTransition", id: `${id}-transition`, keyframes: [{ offset: 0, value: [1] }], isDisabled: false } },
    };
  });
  comp.timeline.noAudioTrack!.components = [marker("cut-intro", "cut-1", "Intro", 0.003), marker("cut-early", "cut-1", "Early", 0.004, 6), marker("cut-middle", "cut-3", "Middle", 0.005)];
  Object.assign(comp, { storyboardCues: [{ id: "cue", anchor: { type: "layer", layerId: "cut-card-2-layer" }, keyframes: [] }] });
  const first = clipsOf(doc)[0];
  first.text.attributes = [{ attribute: { name: "highlight", value: "yellow" }, range: { location: 0, length: 5 } }];
  first.audioSegment!.effects = [volume("cut-1-volume")];
  return doc;
}
export const volume = (id: string) => ({ id, type: "volume", isDisabled: false, keyframes: [{ offset: 0, value: 1 }, { offset: 5, value: 0.5 }] }) as never;

export const FIXTURES = {
  plain,
  pinned,
  /** composition clips that play the recordings, not the sequence */
  trackRef: () => plain([HOST, GUEST, HOST, GUEST]),
  nestedFolder,
  twins,
  struck,
  cards,
} satisfies Record<string, () => DescriptDocument>;
export type FixtureName = keyof typeof FIXTURES;

/** A clip cut out of a track: its word is still in the recording, and plays nowhere. */
export function silenceInPlace(doc: DescriptDocument, sceneId: string, from: number, to: number): void {
  const taus = doc.sequenceScenes!.find((s) => s.id === sceneId)!.timeline.superTau.taus;
  const { id, audioSegment } = taus[0];
  const ref = audioSegment!.mediaRefId!;
  taus.splice(0, 1, clip(id, ref, 0, from), { ...makeTau<TrackT>({ text: "\n", duration: to - from }), id: `${id}-gap` }, clip(`${id}-rest`, ref, to, LENGTH - to));
  // the sequence as a rebuild leaves it: without the word
  for (const r of doc.mediaLibrary.mediaRefs) {
    if (!r.audio?.trackSceneIds?.includes(sceneId)) continue;
    const meta = r.voiceover!.metadata!;
    const gone = meta.alignment!.filter((w) => w.startTime >= from && w.endTime <= to);
    storeWords(meta, { alignment: meta.alignment!.filter((w) => !gone.includes(w)) });
    const said = SAID.filter((s) => !gone.some((g) => g.startTime === s.start));
    for (const scene of [...doc.compositions, ...doc.transcripts, ...(doc.pinScenes ?? [])]) {
      for (const t of scene.timeline.superTau.taus) {
        const a = t.audioSegment;
        if (a?.mediaRefId === r.id) t.text.string = said.filter((s) => s.start >= a.offset && s.start < a.offset + a.duration).map((s) => s.text).join("");
      }
    }
  }
}

/** Point a clip at another ref and span, its text the words there. */
export function recite(tau: Tau, ref: string, offset: number, duration: number): void {
  Object.assign(tau.audioSegment!, { mediaRefId: ref, offset: asTrack(offset), duration });
  tau.text.string = textOf(ref, offset, duration);
}

// ─── Ids ────────────────────────────────────────────────────────────────────

/** The one id every document repeats: the app writes it on every scene. */
const LITERAL = "temp:vo-meta-track";

/** Every object in `node` that has an `id`, by id, with the paths that have it: all but a folder's
 *  entries for compositions and media, whose `id` names another object. The table in
 *  lib/app-validate.ts does not tell how often an id the app lets objects share is used, so this
 *  counts them all; the test holds the two to the same set of ids. */
export function idsIn(node: unknown): Map<string, string[]> {
  const at = new Map<string, string[]>();
  const walk = (v: unknown, path: string): void => {
    if (!v || typeof v !== "object") return;
    const { id, type } = v as { id?: unknown; type?: unknown };
    const names = type === "composition" && !("timeline" in v) || type === "media_reference";
    if (typeof id === "string" && !names && id !== LITERAL) at.set(id, [...(at.get(id) ?? []), path]);
    for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(node, "");
  return at;
}

/** Every string in `node`. */
export function stringsIn(node: unknown, out = new Set<string>()): Set<string> {
  if (typeof node === "string") out.add(node);
  else if (node && typeof node === "object") for (const v of Object.values(node)) stringsIn(v, out);
  return out;
}
