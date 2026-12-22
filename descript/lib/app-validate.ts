/**
 * app-validate.ts — would the Descript app accept this document?
 *
 * A PORT of the app's own `Documents.validate`, not the app's code. Ported from the web build
 * 157.0.13 (document version 153.0.1, 2026-12-18; `reference/build-2026-12-18-157.0.13/`), where
 * it is module 695141 `tf`. The names in brackets below are that build's module and export. The
 * port is checked against the app's code itself by test/app-validate-oracle.test.ts, which runs
 * when a copy of the build's bundles is named in DESCRIPT_APP_BUNDLES.
 *
 * What the app checks, in its order, and what each function here ports:
 *   1. ids and references                  `referenceProblems`   716471 `K` → 637615 `t` → 431629 `tf`
 *   2. storyboard compositions and layers  `storyboardProblems`  161114 `tf`, 990643 `me`
 *   3. component order, compositions only  `componentProblems`   745745 `getAreComponentsOrdered`
 *   4. text against alignment, all scenes  `alignmentProblems`   745745 `tausAndDataBasic` → 586347 `dA`
 *
 * The app throws at the first problem; `appWouldReject` lists all of them, the app's first one
 * first, and `appProblems` lists them with the object each is about. Where the app runs this (on load it only logs; on an edit, a merge or an encode it
 * throws), and what it does not check: docs/document-format.md, "What the app checks".
 *
 * Not ported: the test of whether AI speech is current. A clip that plays generated speech, or
 * typed text waiting for it (`isScratchText`), is never reported here; the app reports one whose
 * speech is current and whose text does not pair.
 *
 * PURE: imports types only, so any layer (transport included) can use it.
 */

import type { AlignmentWord, DescriptDocument, MediaRef, SceneBase, Tau } from "./types.js";

// ─── The document as the app reads it ───────────────────────────────────────
// Raw: a field our types call required can be missing from a document, and the app's answer to
// that is part of what is ported.

type Raw = Record<string, unknown>;
type RawTau = Omit<Tau, "defaultSpeaker"> & { overdubInfo?: { state?: string }; recordingSession?: unknown; visual?: unknown; };
type RawSegment = NonNullable<Tau["audioSegment"]> & { isFreezeFrame?: boolean };
type RawRef = MediaRef & { image?: unknown };
interface RawComponent {
  id?: string;
  tauAnchor: { tauId: string; location: number };
  offsetFromBaseTime: number;
  offsetFromAnchor: number;
  sortTiebreaker: number;
  layers?: Raw[];
  effects?: unknown[];
}
type RawTrack = { components: RawComponent[] } | undefined;
interface RawScene {
  id: string;
  name?: string;
  type?: string;
  timeline: { superTau: { taus: RawTau[] } } & Record<string, RawTrack | unknown>;
}

const track = (scene: RawScene, name: string): RawTrack => scene.timeline[name] as RawTrack;
const tausOf = (scene: RawScene): RawTau[] => scene.timeline.superTau.taus;
const segmentOf = (tau: RawTau): RawSegment | undefined => tau.audioSegment;

/** The scene lists `ow` (990643) walks, in its order. */
const SCENE_LISTS = ["compositions", "transcripts", "sequenceScenes", "pinScenes", "restorableScenes"] as const;

/** Every scene of the document that holds clips, of every kind, in the app's order: compositions,
 *  transcripts, track scenes, pinned layers and restorable scenes. */
export function documentScenes(doc: DescriptDocument): { list: (typeof SCENE_LISTS)[number]; scene: SceneBase }[] {
  return SCENE_LISTS.flatMap((list) => ((doc[list] ?? []) as SceneBase[]).map((scene) => ({ list, scene })));
}

/** One reason the app would reject the document. */
export interface AppProblem {
  /** "text" for clip text that is not its alignment's words */
  kind: string;
  /** the same for the same problem in an earlier or later version of the document */
  key: string;
  /** the object it is about: a clip, a scene, or the id that is shared or missing */
  id: string;
  /** starts with the app's own words */
  message: string;
}
const problem = (kind: string, id: string, message: string): AppProblem => ({ kind, key: `${kind}:${id}`, id, message });

// ─── 1. Ids and references ──────────────────────────────────────────────────

/** Where the document declares an object with an id (`entity`) and where it names one (`ref`).
 *  Printed from the app's compiled declarations (646736 over the document schema 395486 `xr`). */
type Decl =
  | { kind: "entity"; type: string; sharedOk: boolean }
  | { kind: "ref"; types: string[]; weak: boolean; except?: string }
  | { kind: "object"; fields: [string, Decl][] }
  | { kind: "array"; item: Decl }
  | { kind: "record"; value: Decl }
  | { kind: "byType"; on: string; absent?: string; of: Record<string, Decl> };

const entity = (type: string): Decl => ({ kind: "entity", type, sharedOk: false });
/** An id the app lets several objects share (its `allowLegacyDuplicateIds`). */
const sharedId = (type: string): Decl => ({ kind: "entity", type, sharedOk: true });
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

const TIMELINE = obj({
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
});

const scene = (type: string, more: Record<string, Decl> = {}): Decl =>
  obj({
    effects: list(EFFECT),
    storyboardCues: list(
      obj({
        id: sharedId("storyboardCue"),
        anchor: obj({ layerId: ref("cardLayer") }),
        keyframes: list(obj({ id: sharedId("cueKeyframe") })),
      }),
    ),
    timeline: TIMELINE,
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

const DOCUMENT = obj({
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
  compositions: list(
    scene("composition", {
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
  ),
  transcripts: list(scene("transcript", { transcriptVoiceoverRefId: ref("mediaReference") })),
  pinScenes: list(
    scene("pinTrack", {
      headTransition: obj({ effect: EFFECT }),
      tailTransition: obj({ effect: EFFECT }),
      presetAnimations: list(obj({ id: entity("presetAnimation") })),
      linkGroupId: sharedId("linkGroup"),
    }),
  ),
  sequenceScenes: list(scene("sequenceTrack")),
  restorableScenes: list(scene("restorableTrack")),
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

interface IdUse {
  entities: { type: string; sharedOk: boolean }[];
  refs: { types: string[]; weak: boolean; at: string }[];
}

/** Every id the document declares or names. A reference is kept once per id, type and kind. */
function idUses(doc: unknown): Map<string, IdUse> {
  const uses = new Map<string, IdUse>();
  const seenRefs = new Set<string>();
  const path: (string | number)[] = [];
  const useOf = (id: string): IdUse => {
    let u = uses.get(id);
    if (!u) uses.set(id, (u = { entities: [], refs: [] }));
    return u;
  };
  const walk = (decl: Decl, value: unknown): void => {
    switch (decl.kind) {
      case "entity":
        if (typeof value === "string") useOf(value).entities.push({ type: decl.type, sharedOk: decl.sharedOk });
        return;
      case "ref": {
        if (typeof value !== "string" || value === decl.except) return;
        const key = `${value}\0${decl.types.join("|")}\0${decl.weak}`;
        if (seenRefs.has(key)) return;
        seenRefs.add(key);
        useOf(value).refs.push({ types: decl.types, weak: decl.weak, at: path.join(">") });
        return;
      }
      case "object": {
        if (!value || typeof value !== "object") return;
        for (const [k, d] of decl.fields) {
          const v = (value as Raw)[k];
          if (v === undefined) continue;
          path.push(k);
          walk(d, v);
          path.pop();
        }
        return;
      }
      case "array":
        if (!Array.isArray(value)) return;
        for (let i = 0; i < value.length; i++) {
          path.push(i);
          walk(decl.item, value[i]);
          path.pop();
        }
        return;
      case "record":
        if (!value || typeof value !== "object") return;
        for (const [k, v] of Object.entries(value)) {
          path.push(k);
          walk(decl.value, v);
          path.pop();
        }
        return;
      case "byType": {
        if (!value || typeof value !== "object") return;
        const type = (value as Raw)[decl.on] ?? decl.absent;
        const d = typeof type === "string" && Object.hasOwn(decl.of, type) ? decl.of[type] : undefined;
        if (d) walk(d, value);
        return;
      }
    }
  };
  walk(DOCUMENT, doc);
  return uses;
}

/** [716471 `K`, 431629 `tf`] Two objects with one id, a reference to nothing, or a reference to
 *  an object of the wrong type. The app reports all of these in one error. */
function referenceProblems(doc: unknown): AppProblem[] {
  const out: AppProblem[] = [];
  for (const [id, { entities, refs }] of idUses(doc)) {
    if (entities.length > 1 && !entities.every((e) => e.sharedOk)) {
      const types = [...new Set(entities.map((e) => e.type))].sort().join(" and ");
      out.push(problem("shared id", id, `Multiple ${types} objects with the same id: ${id}`));
    } else if (entities.length > 0) {
      const type = entities[0].type;
      for (const r of refs) {
        if (!r.types.includes(type)) out.push(problem("reference type", id, `Invalid reference type ${r.types.join(" | ")}, expected ${type}, location: ${r.at}`));
      }
    } else if (refs.some((r) => !r.weak)) {
      const types = [...new Set(refs.map((r) => r.types.join(" | ")))].join(" || ");
      out.push(problem("missing", id, `Missing ${types} object with id: ${id}, referenced from: ${refs.map((r) => r.at).join(", ")}`));
    }
  }
  return out;
}

// ─── Words: the app's tokenizer and word comparison ─────────────────────────

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** 878362 `g`: punctuation, symbols and format characters, except an apostrophe or an emoji. */
const STRIPPED = /(?!'|\p{Emoji_Modifier_Base}\p{Emoji_Modifier}?|\p{Emoji_Presentation}|\p{Emoji}\uFE0F)[\p{P}\p{S}\p{Cf}]/gu;
/** 488938 `eG`: newlines, spaces, the app's zero-width markers, and its wordless-media bars. */
const BLANK_CHAR = /[\p{Z}\t\n\v\f\r\x85\u200B\u200C\u2500-\u2505]/u;
/** 488938 `DP`, one UTF-16 unit at a time: a character a word can hold. */
const WORD_CHAR = /^(?![\p{Z}\p{P}\n-\r\x85\t\u2500-\u2505\u200B\u200C])./u;
const TAG_WORDS = new Set(["<SPOKEN_NOISE>", "!SIL", "<TAG>", "<PLACEHOLDER>"]);

const hasChar = (s: string, test: (c: string) => boolean): boolean => {
  for (let i = 0; i < s.length; i++) if (test(s.charAt(i))) return true;
  return false;
};
const hasNonBlank = (s: string): boolean => hasChar(s, (c) => !BLANK_CHAR.test(c));
const hasWordChar = (s: string): boolean => hasChar(s, (c) => WORD_CHAR.test(c));

const canonicalCache = new Map<string, string | undefined>();

/** [878362 `RF`] The form two words are compared in, or undefined for a string with no word. */
function canonicalWord(word: string): string | undefined {
  if (canonicalCache.has(word)) return canonicalCache.get(word);
  let w = word.toUpperCase();
  if (!TAG_WORDS.has(w)) {
    w = w.replace(/\u2019/g, "'").replace(STRIPPED, "");
    while (w.startsWith("'") || w.startsWith('"')) w = w.slice(1);
    while (w.endsWith("'") || w.endsWith('"')) w = w.slice(0, -1);
  }
  const out = TAG_WORDS.has(w) || hasNonBlank(w) ? w : undefined;
  if (canonicalCache.size >= 50_000) canonicalCache.clear();
  canonicalCache.set(word, out);
  return out;
}

interface TextWord {
  word: string;
  canonical: string;
  location: number;
}

/** The scanner's whitespace (583977 `isWhitespace`), which is not JavaScript's `\s`. */
const TOKEN = /[^\u2028\u2029 \u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\n\v\f\r\x85\t]+/g;
const IS_SPACE = /[\u2028\u2029 \u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\n\v\f\r\x85\t]/;
const OUTER_PUNCTUATION = /^(\p{P}*)((\P{P}.*\P{P})|\P{P})\p{P}*$/u;

/** [583977 `enumerateWords`] The words of a clip's text. */
function textWords(text: string): TextWord[] {
  if (CJK.test(text)) return cjkWords(text);
  const out: TextWord[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const parts = OUTER_PUNCTUATION.exec(m[0]);
    if (!parts) continue;
    const canonical = canonicalWord(parts[2]);
    if (canonical) out.push({ word: parts[2], canonical, location: m.index + parts[1].length });
  }
  return out;
}

/** [583977 `chineseJapaneseEnumerateWords`] Each Han or kana character is a word of its own. */
function cjkWords(text: string): TextWord[] {
  const out: TextWord[] = [];
  const all = /^\p{P}+$/u;
  const edge = /^[\p{P}\p{Z}\s]$/u;
  let word: string | undefined;
  let start: number | undefined;
  for (let i = 0; i < text.length; i++) {
    const next = text[i + 1] as string | undefined;
    if (!edge.test(text[i])) {
      if (word) word = text.slice(start, i + 1);
      else {
        start = i;
        word = text[i];
      }
    }
    const ends = !next || IS_SPACE.test(next) || (word && CJK.test(word) && !all.test(next)) || (word && CJK.test(next));
    if (!ends) continue;
    if (word && start !== undefined) {
      const canonical = canonicalWord(word);
      if (canonical) out.push({ word, canonical, location: start });
    }
    word = undefined;
    start = undefined;
  }
  return out;
}

/** The app's error for an alignment entry that is not a word: it gives up on the document. */
const NO_WORD = "No aligned word for word string";

/** [645938 `lJ`, 878362 `X_`] Undefined when the text is the slice's words in order, else why not. */
function pairProblem(slice: AlignmentWord[], text: TextWord[]): string | undefined {
  for (let i = 0; i < text.length; i++) {
    if (i >= slice.length) return `Too many words in str, exceeding ${slice.length}`;
    if (slice[i].word === text[i].word) continue;
    const canonical = canonicalWord(slice[i].word);
    if (canonical === undefined) return `${NO_WORD}: ${JSON.stringify(slice[i].word)}`;
    if (canonical !== text[i].canonical) return `Word mismatch at word ${i}: text "${text[i].word}", alignment "${slice[i].word}"`;
  }
  if (text.length < slice.length) return `Not enough words in str, got ${text.length} but expected ${slice.length}`;
  return undefined;
}

// ─── Which words a clip holds ───────────────────────────────────────────────

const TICK = 1 / 44100;
/** [987897 `o3`] Equal to within one 44.1 kHz sample. */
const near = (a: number, b: number): boolean => Math.abs(a - b) < TICK;

/** The first index in `[0, n)` for which `after` holds, `after` being false then true. */
function firstWhere(n: number, after: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (after(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** [645938 `d3`] The alignment words in `[start, start + duration]`: a word an edge cuts is held
 *  when at least half of it is inside, an exact half going to the later clip. lib/word-slice.ts is
 *  our rule for the same thing; this one also keeps the app's one-sample tolerance and its
 *  exception for a tagged entry (a sound or a silence), which stays however little is inside. */
function clipWords(alignment: AlignmentWord[], start: number, duration: number): AlignmentWord[] {
  const end = start + duration;
  let first = firstWhere(alignment.length, (i) => !(near(alignment[i].endTime, start) || alignment[i].endTime < start));
  let last = firstWhere(alignment.length, (i) => near(alignment[i].startTime, end) || alignment[i].startTime > end) - 1;
  if (first >= alignment.length || last < 0) return [];
  const f = alignment[first];
  const l = alignment[last];
  if (first !== last) {
    if (!f.tag && f.startTime < start && f.endTime - start < (f.endTime - f.startTime) * 0.5) first += 1;
    if (!l.tag && l.endTime > end && end - l.startTime <= (l.endTime - l.startTime) * 0.5) last -= 1;
  } else {
    const inside = Math.min(f.endTime, end) - Math.max(f.startTime, start);
    if (f.tag || inside < (f.endTime - f.startTime) * 0.5) return [];
  }
  return first <= last ? alignment.slice(first, last + 1) : [];
}

// ─── Clips ──────────────────────────────────────────────────────────────────

/** 474589 `vb`: media holding generated speech. */
const isGeneratedVoice = (r: RawRef): boolean => r.source === "overdub" || r.source === "lipSync" || r.source === "ttsDub";
/** 877063 `DK`: the clip plays the media's sound. */
const playsAudio = (s: RawSegment): boolean => s.channels !== "video" && !s.isFreezeFrame;
/** 586347 `bR`. */
const isRealAudio = (tau: RawTau, r: RawRef | undefined): boolean =>
  !tau.overdubInfo && !!tau.audioSegment?.mediaRefId && !segmentOf(tau)?.isFreezeFrame && !!r?.audio && !isGeneratedVoice(r);

/** [772651 `wD`] A clip of a recording that has no transcript. The app works this out from the
 *  clip and its media; it does not read `isScriptClip`. */
function isScriptClip(tau: RawTau, r: RawRef | undefined, sceneType: string | undefined): boolean {
  if (sceneType === "pin" || sceneType === "restorable") return false;
  if (tau.recordingSession !== undefined) return true;
  const s = segmentOf(tau);
  if (tau.visual !== undefined || tau.overdubInfo !== undefined || s?.mediaRefId === undefined || s.isFreezeFrame) return false;
  if (s.duration <= 0 || near(s.duration, 0)) return false;
  if (!r) return true;
  if (isGeneratedVoice(r)) return false;
  return !(r.audio && r.voiceover) || !(playsAudio(s) && (r.voiceover.metadata?.alignment?.length ?? 0) > 0);
}

/** [586347 `MF`] Typed text with no recording behind it, or generated speech. */
function isScratchText(tau: RawTau, r: RawRef | undefined): boolean {
  if (tau.recordingSession || tau.visual || tau.text.string.length === 0) return false;
  if (isScriptClip(tau, r, "composition") || isRealAudio(tau, r)) return false;
  const s = segmentOf(tau);
  if (s && (s.mediaRefId === undefined || s.isFreezeFrame)) return false;
  if (!tau.overdubInfo && r && (r.video || r.image) && !isGeneratedVoice(r)) return false;
  return !(s && s.duration === 0.1);
}

/** What the later checks need of a clip, worked out once per scene. */
interface Clip {
  tau: RawTau;
  index: number;
  /** its start on the scene's clock; a struck clip takes no time */
  start: number;
  rendered: number;
  /** the alignment words it holds, on its media's clock; undefined when it reads no alignment */
  slice: AlignmentWord[] | undefined;
  words: TextWord[];
  /** why text and `slice` do not pair */
  mismatch: string | undefined;
  scriptClip: boolean;
  ref: RawRef | undefined;
}

/** [745745 `tausAndDataBasic`, 586347 `VA`] */
function clipsOf(scene: RawScene, refs: Map<string, RawRef>): Clip[] {
  let clock = 0;
  return tausOf(scene).map((tau, index) => {
    const s = segmentOf(tau);
    const r = s?.mediaRefId === undefined ? undefined : refs.get(s.mediaRefId);
    const alignment = s && playsAudio(s) ? r?.voiceover?.metadata?.alignment : undefined;
    const slice = s && alignment ? clipWords(alignment, s.offset, s.duration) : undefined;
    const words = textWords(tau.text.string);
    // Typed text with no media is timed at 0.4 s a word (586347 `HJ`).
    const rendered = tau.isBlocked ? 0 : s ? s.duration / (s.speed as number) : isScratchText(tau, r) ? words.length * 0.4 : 0;
    const start = clock;
    clock += rendered;
    return { tau, index, start, rendered, slice, words, mismatch: slice && pairProblem(slice, words), scriptClip: isScriptClip(tau, r, scene.type), ref: r };
  });
}

// ─── 2 and 3. Storyboard compositions, component order ──────────────────────

/** [516401 `tp`] Seconds into a clip at a text location. Throws, as the app does, on a location
 *  that is not a whole number. */
function timeAtText({ tau, slice, words, mismatch, rendered, scriptClip }: Clip, location: number): number {
  if (tau.isBlocked) return 0;
  if (!Number.isInteger(location)) throw new Error("Expected offset to be an integer");
  const s = segmentOf(tau);
  if (scriptClip) return s && location > 0 ? rendered : 0;
  if (tau.visual !== undefined || (s && (s.mediaRefId === undefined || s.isFreezeFrame))) return 0;
  if (!s) return 0;
  if (!tau.ignoreAlignment && slice && !mismatch) {
    const i = words.findIndex((w) => location < w.location + w.word.length);
    if (i === 0 && location <= words[0].location) return 0;
    if (i >= 0) return Math.min(rendered, Math.max(0, (slice[i].startTime - s.offset) / (s.speed as number)));
    return words.length > 0 ? rendered : 0;
  }
  if (s.duration === 0) return 0;
  if (location >= tau.text.string.length) return rendered;
  const before = words.filter((w) => w.location + w.word.length <= location).length;
  return words.length === 0 ? 0 : (before / words.length) * rendered;
}

/** [283234 `OQ`] A component's time on the scene's clock. */
function componentTime(clip: Clip, c: RawComponent): number {
  if (clip.tau.isBlocked) return clip.start;
  const t = clip.start + timeAtText(clip, c.tauAnchor.location) + c.offsetFromBaseTime / (clip.tau.audioSegment?.speed ?? 1);
  return t < 0 ? 0 : t;
}

/** [283234 `aU`] May `b` come after `a`? */
function follows(clips: Map<string, Clip>, a: RawComponent, b: RawComponent): boolean {
  const ca = clips.get(a.tauAnchor.tauId);
  const cb = clips.get(b.tauAnchor.tauId);
  if (!ca || !cb) return false;
  const ta = componentTime(ca, a);
  const tb = componentTime(cb, b);
  if (!near(ta, tb)) return ta < tb;
  if (ca !== cb) return ca.index < cb.index;
  if (a.tauAnchor.location !== b.tauAnchor.location) return a.tauAnchor.location < b.tauAnchor.location;
  if (a.offsetFromBaseTime !== b.offsetFromBaseTime) return a.offsetFromBaseTime < b.offsetFromBaseTime;
  return a.sortTiebreaker < b.sortTiebreaker;
}

/** 672559 `g4`: the tracks whose components must be in order. Cues are not among them. */
const ORDERED = ["LEGACY_voiceoverMetadataTrack", "noAudioTrack", "pins", "cards"] as const;

/** [745745 `getAreComponentsOrdered`, 657115 `gP`] */
function componentProblems(scene: RawScene, clips: Clip[]): AppProblem[] {
  const byId = new Map(clips.map((c) => [c.tau.id, c]));
  const out: AppProblem[] = [];
  for (const name of ORDERED) {
    const components = track(scene, name)?.components;
    // A migration gives every scene the legacy track, so a document without that one is not reported.
    if (!components) {
      if (name !== "LEGACY_voiceoverMetadataTrack") out.push(problem(`no ${name}`, scene.id, `Cannot read properties of undefined (reading 'components'): ${label(scene)} has no ${name} track`));
      continue;
    }
    for (let i = 1; i < components.length; i++) {
      let ok: boolean;
      try {
        ok = follows(byId, components[i - 1], components[i]) && !(components[i].sortTiebreaker < components[i - 1].sortTiebreaker);
      } catch {
        ok = false;
      }
      if (!ok) {
        out.push(problem(`order of ${name}`, scene.id, `Components are in incorrect order: ${label(scene)} ${name}[${i - 1}] and [${i}]`));
        break;
      }
    }
  }
  return out;
}

/** [161114 `oA`] Every composition starts with a card on its first clip, and no card holds one
 *  avatar twice [161114 `validateNoDuplicateAvatarCardLayers`]. */
function cardProblems(scene: RawScene, clips: Clip[]): AppProblem[] {
  const out: AppProblem[] = [];
  const cards = track(scene, "cards")?.components ?? [];
  const card = cards.at(0);
  const first = clips.at(0);
  if (first && !card) out.push(problem("no card", scene.id, `Composition has tau but no card: ${label(scene)}`));
  if (first && card) {
    const { tauId, location } = card.tauAnchor;
    const atStart = tauId === first.tau.id && location === 0 && near(Math.max(0, componentTime(first, card) + card.offsetFromAnchor), 0);
    if (!atStart) out.push(problem("first card", scene.id, `First card boundary is not at composition start: ${label(scene)}`));
  }
  for (const c of cards) {
    const avatars = (c.layers ?? []).filter((l) => l.type === "avatar").map((l) => l.avatarId as string);
    const twice = avatars.find((a, i) => avatars.indexOf(a) !== i);
    if (twice !== undefined) out.push(problem("avatar twice", c.id ?? scene.id, `Duplicate avatar card layer present for avatar id: ${twice}`));
  }
  return out;
}

/** [990643 `me`] A pinned layer with nothing in it. */
function isPlaceholderPin(scene: RawScene, refs: Map<string, RawRef>): boolean {
  const isGap = (t: RawTau) => !!t.audioSegment && t.audioSegment.mediaRefId === undefined && t.visual === undefined;
  const clip = tausOf(scene).find((t) => !isGap(t) && (t.audioSegment !== undefined || hasNonBlank(t.text.string)));
  if (!clip) return true;
  if (clip.visual) return false;
  const s = segmentOf(clip);
  const r = s?.mediaRefId === undefined ? undefined : refs.get(s.mediaRefId);
  return !s || !r || !(r.image || (r.video && s.channels !== "audio") || (r.audio && playsAudio(s)));
}

/** The compositions the app's card check reaches: those listed in the composition folder. */
function* folderCompositions(doc: DescriptDocument): Generator<string> {
  type Item = { id: string; type: string; items?: Item[] };
  const walk = function* (f: { items?: Item[] }): Generator<string> {
    for (const item of f.items ?? []) {
      if (item.type === "composition") yield item.id;
      else if (item.type === "folder") yield* walk(item);
    }
  };
  yield* walk((doc.rootCompositionFolder ?? doc.rootFolder ?? {}) as { items?: Item[] });
}

// ─── 4. Text against alignment ──────────────────────────────────────────────

/** [586347 `dA`] A clip's text is not the words its media's alignment has there. A struck clip
 *  (`isBlocked`) is checked like any other, and `isScriptClip` is not read. */
function alignmentProblems(scene: RawScene, clips: Clip[]): AppProblem[] {
  const out: AppProblem[] = [];
  for (const { tau, slice, mismatch, ref: r } of clips) {
    if (r?.voiceover && !r.voiceover.metadata) {
      out.push(problem("no metadata", r.id, `Cannot read properties of undefined (reading 'alignment'): media ${r.id} has a voiceover with no metadata`));
      continue;
    }
    if (tau.ignoreAlignment || segmentOf(tau)?.isFreezeFrame || !r?.voiceover?.metadata?.alignment) continue;
    if (isScratchText(tau, r) || (tau.overdubInfo?.state !== undefined && tau.overdubInfo.state !== "done")) continue;
    if (!slice?.length && !hasWordChar(tau.text.string)) continue;
    if (slice && !mismatch) continue;
    const why = mismatch ?? "text on a clip that plays no sound";
    const error = why.startsWith(NO_WORD) ? NO_WORD : "Document has corrupt text/audio alignment data";
    out.push(problem("text", tau.id, `${error}: ${label(scene)} tau ${tau.id} @ ${tau.audioSegment?.offset.toFixed(2)}s: ${why}`));
  }
  return out;
}

const label = (scene: RawScene): string => `${scene.type ?? "scene"} "${scene.name ?? scene.id}"`;

// ─── The whole check ────────────────────────────────────────────────────────

/** Every reason the app would call this document invalid, in the app's order; empty when it would
 *  accept it. The claim in `doc.validity` is not read: the current app does not. */
export function appProblems(doc: DescriptDocument): AppProblem[] {
  try {
    const problems = referenceProblems(doc);
    const { refs, scenes } = parts(doc);
    const clips = new Map(scenes.flat().map((s) => [s, clipsOf(s, refs)]));
    const [compositions, , , pinScenes] = scenes;
    if (doc.isStoryboard) {
      const byId = new Map(compositions.map((c) => [c.id, c]));
      for (const id of folderCompositions(doc)) {
        const c = byId.get(id);
        if (c) problems.push(...cardProblems(c, clips.get(c)!));
      }
      for (const p of pinScenes) {
        if (isPlaceholderPin(p, refs)) problems.push(problem("empty pin", p.id, `Placeholder track types are deprecated. Invalid track: ${p.id}`));
      }
    }
    for (const c of compositions) problems.push(...componentProblems(c, clips.get(c)!));
    for (const s of scenes.flat()) problems.push(...alignmentProblems(s, clips.get(s)!));
    return problems;
  } catch (e) {
    // The app does the same: whatever its check throws, the document is invalid.
    const why = e instanceof Error ? e.message : String(e);
    return [problem("unreadable", why, `The document cannot be read: ${why}`)];
  }
}

/** Would the Descript app reject this document? Each reason, in words; empty for no. */
export const appWouldReject = (doc: DescriptDocument): string[] => appProblems(doc).map((p) => p.message);

function parts(doc: DescriptDocument): { refs: Map<string, RawRef>; scenes: RawScene[][] } {
  return {
    refs: new Map((doc.mediaLibrary.mediaRefs as RawRef[]).map((r) => [r.id, r])),
    scenes: SCENE_LISTS.map((k) => (doc[k] ?? []) as unknown as RawScene[]),
  };
}
