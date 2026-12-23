/**
 * app-clips.ts — a clip as the Descript app reads it: the words of its text, the alignment words
 * in its span, whether the two pair, and when it plays.
 *
 *   in      a scene, and its media refs by id
 *   out     `clipsOf`: one `AppClip` per clip, each fact worked out when first read
 *   owns    the ports of the app's tokenizer, word slice, pairing and clip clock
 *   not     what is wrong with a document (lib/app-validate.ts), in what order anchors must stand
 *           (lib/component-order.ts), our own formatted words
 *
 * Module numbers and names in brackets are the app's (web build 157.0.13, see lib/app-validate.ts).
 * PURE and browser-clean.
 */

import { playedLen, type RecDur } from "./clock-types.js";
import { plainOf } from "./plain.js";
import type { AlignmentWord, DescriptDocument, MediaRef, Tau } from "./types.js";

// ─── The document as the app reads it ───────────────────────────────────────
// Raw: a field our types call required can be missing from a document, and the app's answer to
// that is part of what is ported.

export type Raw = Record<string, unknown>;
export type RawTau = Omit<Tau, "defaultSpeaker"> & { overdubInfo?: { state?: string }; recordingSession?: unknown; visual?: unknown; };
type RawSegment = NonNullable<Tau["audioSegment"]> & { isFreezeFrame?: boolean };
export type RawRef = MediaRef & { image?: unknown };
export interface RawComponent {
  id?: string;
  tauAnchor: { tauId: string; location: number };
  offsetFromBaseTime: RecDur;
  offsetFromAnchor: number;
  sortTiebreaker: number;
  layers?: Raw[];
  effects?: unknown[];
}
export type RawTrack = { components: RawComponent[] } | undefined;
export interface RawScene {
  id: string;
  name?: string;
  type?: string;
  timeline: { superTau: { taus: RawTau[] } } & Record<string, RawTrack | unknown>;
}

export const track = (scene: RawScene, name: string): RawTrack => scene.timeline[name] as RawTrack;
export const tausOf = (scene: RawScene): RawTau[] => scene.timeline.superTau.taus;
export const segmentOf = (tau: RawTau): RawSegment | undefined => tau.audioSegment;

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
export const hasNonBlank = (s: string): boolean => hasChar(s, (c) => !BLANK_CHAR.test(c));
export const hasWordChar = (s: string): boolean => hasChar(s, (c) => WORD_CHAR.test(c));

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
    let t = tokenCache.get(m[0]);
    if (t === undefined) {
      if (tokenCache.size >= 50_000) tokenCache.clear();
      tokenCache.set(m[0], (t = tokenWord(m[0])));
    }
    if (t) out.push({ word: t.word, canonical: t.canonical, location: m.index + t.lead });
  }
  return out;
}

const tokenCache = new Map<string, ReturnType<typeof tokenWord>>();
/** The word in a token, and how much punctuation leads it; null when it holds none. */
function tokenWord(token: string): { word: string; canonical: string; lead: number } | null {
  const parts = OUTER_PUNCTUATION.exec(token);
  const canonical = parts && canonicalWord(parts[2]);
  return canonical ? { word: parts[2], canonical, lead: parts[1].length } : null;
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
export const NO_WORD = "No aligned word for word string";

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
export const near = (a: number, b: number): boolean => Math.abs(a - b) < TICK;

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

/** Why the app would refuse `text` on a clip playing this span of a media, by the app's own slice
 *  and pairing; undefined when it pairs. What a text we write is held to (test/clip-text.test.ts). */
export const textProblem = (text: string, alignment: AlignmentWord[], offset: number, duration: number): string | undefined =>
  pairProblem(clipWords(alignment, offset, duration), textWords(text));

// ─── Clips ──────────────────────────────────────────────────────────────────

/** 474589 `vb`: media holding generated speech. */
const isGeneratedVoice = (r: RawRef): boolean => r.source === "overdub" || r.source === "lipSync" || r.source === "ttsDub";
/** 877063 `DK`: the clip plays the media's sound. */
export const playsAudio = (s: RawSegment): boolean => s.channels !== "video" && !s.isFreezeFrame;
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
export function isScratchText(tau: RawTau, r: RawRef | undefined): boolean {
  if (tau.recordingSession || tau.visual || tau.text.string.length === 0) return false;
  if (isScriptClip(tau, r, "composition") || isRealAudio(tau, r)) return false;
  const s = segmentOf(tau);
  if (s && (s.mediaRefId === undefined || s.isFreezeFrame)) return false;
  if (!tau.overdubInfo && r && (r.video || r.image) && !isGeneratedVoice(r)) return false;
  return !(s && s.duration === 0.1);
}

/** Media refs by id, as a document holds them. */
export type RefOf = (id: string) => MediaRef | undefined;
export const refLookup = (doc: DescriptDocument): RefOf => {
  const byId = new Map(doc.mediaLibrary.mediaRefs.map((r) => [r.id, r]));
  return (id) => byId.get(id);
};

/** One clip of a scene. The parts that read words are worked out when first asked for. */
export class AppClip {
  private pairing?: { slice: AlignmentWord[] | undefined; mismatch: string | undefined };
  private textual?: TextWord[];
  constructor(
    readonly tau: RawTau,
    readonly index: number,
    /** its start on the scene's clock; a struck clip takes no time */
    readonly start: number,
    readonly ref: RawRef | undefined,
    private readonly sceneType: string | undefined,
  ) {}

  /** The words of its text. */
  get words(): TextWord[] {
    return (this.textual ??= textWords(this.tau.text.string));
  }
  private get paired() {
    if (!this.pairing) {
      const s = segmentOf(this.tau);
      const alignment = s && playsAudio(s) ? this.ref?.voiceover?.metadata?.alignment : undefined;
      const slice = s && alignment ? clipWords(plainOf(alignment), s.offset, s.duration) : undefined;
      this.pairing = { slice, mismatch: slice && pairProblem(slice, this.words) };
    }
    return this.pairing;
  }
  /** The alignment words it holds, on its media's clock; undefined when it reads no alignment. */
  get slice(): AlignmentWord[] | undefined {
    return this.paired.slice;
  }
  /** Why its text and `slice` do not pair. */
  get mismatch(): string | undefined {
    return this.paired.mismatch;
  }
  /** How long it plays. Typed text with no media is timed at 0.4 s a word (586347 `HJ`). */
  get rendered(): number {
    const s = segmentOf(this.tau);
    return this.tau.isBlocked ? 0 : s ? s.duration / (s.speed as number) : isScratchText(this.tau, this.ref) ? this.words.length * 0.4 : 0;
  }
  get scriptClip(): boolean {
    return isScriptClip(this.tau, this.ref, this.sceneType);
  }
}

/** [745745 `tausAndDataBasic`, 586347 `VA`] */
export function clipsOf(scene: RawScene, refOf: RefOf): AppClip[] {
  let clock = 0;
  return tausOf(scene).map((tau, index) => {
    const id = segmentOf(tau)?.mediaRefId;
    const clip = new AppClip(tau, index, clock, id === undefined ? undefined : refOf(id), scene.type);
    clock += clip.rendered;
    return clip;
  });
}

// ─── Time ───────────────────────────────────────────────────────────────────

/** [516401 `tp`] Seconds into a clip at a text location. Throws, as the app does, on a location
 *  that is not a whole number. */
export function timeAtText(clip: AppClip, location: number): number {
  const { tau, words, rendered } = clip;
  if (tau.isBlocked) return 0;
  if (!Number.isInteger(location)) throw new Error("Expected offset to be an integer");
  const s = segmentOf(tau);
  if (clip.scriptClip) return s && location > 0 ? rendered : 0;
  if (tau.visual !== undefined || (s && (s.mediaRefId === undefined || s.isFreezeFrame))) return 0;
  if (!s) return 0;
  if (location === 0 && words.length > 0) return 0; // either way below, without reading the alignment
  const { slice, mismatch } = clip;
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
export function componentTime(clip: AppClip, c: Pick<RawComponent, "tauAnchor" | "offsetFromBaseTime">): number {
  if (clip.tau.isBlocked) return clip.start;
  const t = clip.start + timeAtText(clip, c.tauAnchor.location) + playedLen(c.offsetFromBaseTime, clip.tau.audioSegment?.speed);
  return t < 0 ? 0 : t;
}
