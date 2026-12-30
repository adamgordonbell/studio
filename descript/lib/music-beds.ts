/**
 * music-beds.ts — podcast music beds: lay music WAVs (a bass loop, a ring-out tail) under the
 * speech of a composition as pinned audio layers, optionally opening a silence in the speech for
 * the music to breathe. The verb behind `descript beds`; spec in docs/music-beds.md.
 *
 * Plan (one JSON object):
 *
 *   { "assets": { "loop": "/abs/path/loop.wav", "tail": "/abs/path/tail.wav" },
 *     "beds": [ { "at": "37.2" | "1:17.2" | "word:So#1", "gapBefore": 4.8, "anchor": "each" | "bed",
 *                 "clips": [
 *       { "asset": "loop", "repeat": 5, "crossfade": 0.25, "gain": 0.6, "fadeIn": 0, "fadeOut": 1.5,
 *         "keyframes": [{"offset":0,"value":1},{"offset":5,"value":0.6}], "offset": 0, "duration": 8, "name": "bed" },
 *       { "asset": "tail", "gain": 0.6 } ] } ] }
 *
 *   at          where the bed starts: COMPOSITION time (seconds or m:ss.s), or `word:<w>#<n>` — the
 *               n-th (1-based, default 1) kept occurrence of <w> in the composition.
 *   gapBefore   seconds of silence inserted into the speech right before the start word (a time `at`
 *               snaps to the nearest word start). The bed then starts at the start of the silence.
 *   clips       played back to back. A clip with `repeat: N` is N layers, each starting
 *               `duration - crossfade` after the previous; the inner edges fade over `crossfade`, the
 *               outer edges use the clip's fadeIn/fadeOut. The next clip starts at the end of the
 *               previous one minus that one's crossfade. `offset`/`duration` trim the asset (source
 *               seconds; default the whole file). `keyframes` (volume automation, offset = seconds
 *               from the start of the clip group, value = linear multiplier) are spread over the
 *               repeats with the values at each repeat's edges interpolated, so the automation is
 *               continuous across the loop.
 *   keyframes   (on the bed) the same automation for the whole bed, offset = seconds from the bed's
 *               start: each layer gets the slice under it, edges interpolated. Exclusive with
 *               per-clip keyframes. `descript beds --score` (lib/score.ts) writes this form.
 *   anchor      "each" (default): every layer anchored to the word at/before its own start with a
 *               small nudge — the app's own convention. "bed": every layer anchored to the bed's
 *               start point with the nudge = its offset in the bed, so a later speech edit can't
 *               pull a loop's repeats apart (nudges of many seconds — not something the app was
 *               seen writing).
 *
 * Clocks. Everything here is on the COMPOSITION clock (output seconds: Σ duration/speed over the
 * comp's taus, `coordinate-clock.ts`), except a clip's `offset`/`duration`, which are source seconds
 * of the music file. A layer's position is not stored as a time: it is `tauAnchor {tauId, location}`
 * — `location` a CHARACTER INDEX (caret) into that tau's text — plus `offsetFromBaseTime`, a signed
 * seconds nudge. We read a caret at the first character of a word as that word's start time
 * (clamped into the clip, mapped through the tau's speed); the app's own layers sit on word
 * boundaries the same way (test/fixtures/music-layer). A caret at 0 of a piece we split at a word
 * start is that piece's start either way.
 *
 * Pure: no I/O. Assets arrive already registered (mediaRef ids + durations); uploading and the save
 * gate live in `cli/beds.ts`.
 */

import type { ResolvedProject, ResolvedComposition, FormattedWord, AudioTau } from "./types.js";
import { audioTauAt, isAudioTau } from "./types.js";
import type { Edit, RecordingSpec, SpacerSpec } from "./store/types.js";
import { applyEdits, musicLayerSceneId } from "./store/apply-edits.js";
import { compClipWordsOrStandIn } from "./comp-words.js";
import type { CompWord as CompClipWord } from "./text-layer.js";
import { normalizeWord } from "./text/formatted-word.js";
import { renderedDuration, tauCompStarts, clipOut } from "./coordinate-clock.js";
import { asComp, plus, asRef, earlier, later, playedLen, recordedLen, type CompT, type PlayDur, type RecDur, type RefT } from "./clock-types.js";
import { isHeard } from "./heard.js";
import { spacerSpec } from "./spacer.js";
import { findComp, FRAME } from "./comp-edits.js";
import { formatTimeHundredths, parseTime } from "./utils.js";

// ─── Anchor math ──────────────────────────────────────────────────────────────

/** A caret a layer can be anchored at: the first character of a kept word. */
export interface AnchorPoint {
  tauId: string;
  /** Index among the composition's taus (all of them). */
  tauIndex: number;
  /** Character index into the tau's text. */
  location: number;
  /** Composition time the caret means (the word's start). */
  time: CompT;
  word: FormattedWord<RefT>;
  /** A gap point only (`compGapPoints`): the word is its clip's first but starts after the clip
   *  does, so caret 0 is the CLIP's start; `time` is the clip's start and a gap opens there. */
  clipStart?: true;
}

export interface LayerAnchor {
  tauId: string;
  tauIndex: number;
  location: number;
  offsetFromBaseTime: RecDur;
  /** Composition time of the caret; the nudge past it is played at the clip's speed. */
  anchorTime: CompT;
  word?: string;
}

const EPS = 1e-6;

/** The tau's words in its ref's clock, paired with ITS text (composition formatting). */
function tauWords(project: ResolvedProject, tau: AudioTau): CompClipWord[] {
  return compClipWordsOrStandIn(tau, project.sequenceWordsById.get(tau.audioSegment.mediaRefId) ?? []);
}

/**
 * Every word-start caret of the composition's kept clips, in order, with its composition time.
 * Character positions tile the text as `formatted + trailing` per word (the rule
 * `saveSourceAnchors` re-anchors by, so a re-anchored layer lands on the same caret); a word whose
 * text isn't where the tiling says is skipped rather than guessed. A caret at 0 is kept only when
 * the first word starts at the clip's start (otherwise "location 0" could mean either).
 */
export function compAnchorPoints(project: ResolvedProject, rc: ResolvedComposition): AnchorPoint[] {
  return compWords(project, rc)
    .map((w) => w.point)
    .filter((p): p is AnchorPoint => p !== undefined);
}

/** A kept word of the composition in play order, with its composition time; `point` is its caret
 *  when the word can carry an anchor (see `compAnchorPoints`). */
export interface CompWord {
  word: FormattedWord<RefT>;
  time: CompT;
  tauIndex: number;
  point?: AnchorPoint;
  /** For a clip's first word whose caret 0 isn't anchorable (it starts > 5 ms into the clip):
   *  the clip-start point a gap can still open at. */
  clipStartPoint?: AnchorPoint;
}

/** Every kept word of the composition in play order — the anchorable ones (`compAnchorPoints`) and
 *  the ones whose caret is ambiguous, which still count when matching a transcript by position. */
export function compWords(project: ResolvedProject, rc: ResolvedComposition): CompWord[] {
  const starts = tauCompStarts(rc.taus);
  const out: CompWord[] = [];
  rc.taus.forEach((tau, tauIndex) => {
    if (!isHeard(tau)) return;
    const a = tau.audioSegment;
    const end = plus(a.offset, a.duration);
    const text = tau.text?.string ?? "";
    let cursor = 0;
    for (const w of tauWords(project, tau)) {
      const loc = cursor;
      cursor += w.formatted.length + w.trailing.length;
      const s = earlier(later(w.startTime, a.offset), end);
      if (s >= end - EPS) continue;
      const time = clipOut(a, starts[tauIndex], s);
      const textOk = text.slice(loc, loc + w.formatted.length) === w.formatted;
      const lateFirst = loc === 0 && s - a.offset > 0.005;
      out.push({
        word: w,
        time,
        tauIndex,
        ...(textOk && !lateFirst ? { point: { tauId: tau.id, tauIndex, location: loc, time, word: w } } : {}),
        ...(textOk && lateFirst ? { clipStartPoint: { tauId: tau.id, tauIndex, location: 0, time: starts[tauIndex], word: w, clipStart: true as const } } : {}),
      });
    }
  });
  return out;
}

/** Where a gap can open: every anchor point, plus the clip-start point of each clip whose first
 *  word starts after the clip does (the gap then opens at the clip's start, the lead-in audio stays
 *  with the clip). Word specs for beds with a gap resolve against this list. */
export function compGapPoints(project: ResolvedProject, rc: ResolvedComposition): AnchorPoint[] {
  return compWords(project, rc)
    .map((w) => w.point ?? w.clipStartPoint)
    .filter((p): p is AnchorPoint => p !== undefined);
}

/** Composition time `t` → the caret of the last word starting at or before `t`, plus the nudge
 *  (`t - caret time`, ≥ 0). Before the first word: the first word with a negative nudge. */
export function compTimeToAnchor(project: ResolvedProject, rc: ResolvedComposition, t: CompT, points = compAnchorPoints(project, rc)): LayerAnchor {
  if (points.length === 0) throw new Error(`composition "${rc.composition.name}" has no kept words to anchor a layer to`);
  let best = points[0];
  for (const p of points) {
    if (p.time <= t + EPS) best = p;
    else break;
  }
  return { tauId: best.tauId, tauIndex: best.tauIndex, location: best.location, offsetFromBaseTime: nudgeOf(rc, best.tauIndex, t - best.time), anchorTime: best.time, word: best.word.bare };
}

/** `"So"`, `"So#2"` (also with a `word:` prefix) → the n-th kept occurrence (1-based) of the word,
 *  compared after normalization. Throws listing the count when there is no n-th. */
export function findWord(project: ResolvedProject, rc: ResolvedComposition, spec: string, points = compAnchorPoints(project, rc)): AnchorPoint {
  const m = /^(?:word:)?(.+?)(?:#(\d+))?$/.exec(spec.trim());
  if (!m) throw new Error(`word spec wants word:<w>[#n], got "${spec}"`);
  const want = normalizeWord(m[1]);
  const n = m[2] ? Number(m[2]) : 1;
  if (!want) throw new Error(`word spec "${spec}" has no word characters`);
  if (!(n >= 1)) throw new Error(`word spec "${spec}": occurrence is 1-based`);
  const hits = points.filter((p) => normalizeWord(p.word.bare) === want);
  if (hits.length < n) throw new Error(`"${m[1]}" occurs ${hits.length}× in "${rc.composition.name}" — no occurrence #${n}`);
  return hits[n - 1];
}

/** A word spec → the anchor at its caret, nudge 0. */
export function wordToAnchor(project: ResolvedProject, rc: ResolvedComposition, spec: string): LayerAnchor {
  const p = findWord(project, rc, spec);
  return { tauId: p.tauId, tauIndex: p.tauIndex, location: p.location, offsetFromBaseTime: 0, anchorTime: p.time, word: p.word.bare };
}

/** The inverse, for reporting: where a `{tauId, location, offsetFromBaseTime}` anchor lands on the
 *  composition clock. A caret that is not a word start reads as the tau's start (location 0) or,
 *  failing that, char-proportionally through the tau (the component-order approximation). */
export function anchorToCompTime(project: ResolvedProject, rc: ResolvedComposition, a: { tauId: string; location: number; offsetFromBaseTime?: RecDur }, points = compAnchorPoints(project, rc)): CompT {
  const i = rc.taus.findIndex((t) => t.id === a.tauId);
  if (i < 0) throw new Error(`anchor tau ${a.tauId} is not in "${rc.composition.name}"`);
  if (rc.taus[i].isBlocked) return tauCompStarts(rc.taus)[i]; // as the app: `componentTime`, lib/app-clips.ts
  const nudge = playedLen(a.offsetFromBaseTime ?? 0, rc.taus[i].audioSegment?.speed);
  const hit = points.find((p) => p.tauId === a.tauId && p.location === a.location);
  if (hit) return plus(hit.time, nudge);
  const start = tauCompStarts(rc.taus)[i];
  const tau = rc.taus[i];
  const len = tau.text?.string?.length ?? 0;
  const rendered = renderedDuration(tau.audioSegment);
  return asComp(start + (len > 0 ? (a.location / len) * rendered : 0) + nudge);
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
/** How a layer `s` seconds from its caret is stored: the app plays the nudge at the clip's speed
 *  (`componentTime`, lib/app-clips.ts). */
const nudgeOf = (rc: ResolvedComposition, tauIndex: number, s: PlayDur): RecDur => round6(recordedLen(s, rc.taus[tauIndex].audioSegment?.speed));

// ─── Spacer insert ────────────────────────────────────────────────────────────

/** What a clip becomes when a gap is put in it. */
type ClipPiece = RecordingSpec | SpacerSpec;

/**
 * Open `duration` seconds of silence in the composition right before `word` (an anchor point):
 * one `replaceTau` splitting the clip into [before] [spacer] [after] — patch-word's three-piece
 * split, with the middle piece a `spacerSpec`. Every piece omits `text`: applyEdits carves each media
 * piece's words for its own span and gives the spacer a blank (no media, no words). A word at (within a frame of) the clip's start gives [spacer] [clip].
 * Composition only; the sequence is untouched.
 */
export function insertSpacerAtWord(rc: ResolvedComposition, word: AnchorPoint, duration: PlayDur): { edits: Edit[]; pieces: ClipPiece[]; splitAt: number } {
  if (!(duration > 0)) throw new Error(`gap must be > 0 s, got ${duration}`);
  const tau = rc.taus[word.tauIndex];
  if (!tau || tau.id !== word.tauId || !isAudioTau(tau)) throw new Error(`insertSpacerAtWord: tau ${word.tauId} moved`);
  const a = tau.audioSegment;
  const end = plus(a.offset, a.duration);
  const speed = a.speed || 1;
  let s: RefT = earlier<RefT>(later<RefT>(word.word.startTime, a.offset), end);
  if (s - a.offset < FRAME || word.clipStart) s = a.offset;
  if (end - s < FRAME) throw new Error(`"${word.word.bare}" starts within a frame of its clip's end — nothing to put after the gap`);
  const piece = (o: RefT, d: number): RecordingSpec => ({ mediaRefId: a.mediaRefId, offset: o, duration: d, speed, gain: a.gain ?? 1, suppressAutoMerge: true });
  const spacer = spacerSpec(duration);
  const pieces: ClipPiece[] = s > a.offset ? [piece(a.offset, s - a.offset), spacer, piece(s, end - s)] : [spacer, piece(s, end - s)];
  return { edits: [{ type: "replaceTau", tauId: tau.id, newTaus: pieces }], pieces, splitAt: s };
}

// ─── Plan spec ────────────────────────────────────────────────────────────────

export interface Keyframe {
  offset: number;
  value: number;
}

export interface BedClipSpec {
  asset: string;
  repeat?: number;
  crossfade?: number;
  gain?: number;
  fadeIn?: number;
  fadeOut?: number;
  keyframes?: Keyframe[];
  /** Source seconds into the asset; default 0. */
  offset?: number;
  /** Source seconds; default the rest of the asset. */
  duration?: number;
  name?: string;
}

export interface BedSpec {
  at: string | number;
  gapBefore?: PlayDur;
  anchor?: "each" | "bed";
  /** Volume automation for the whole bed: offset = seconds from the bed's start, spread over every
   *  layer by its position in the bed. Exclusive with per-clip keyframes. */
  keyframes?: Keyframe[];
  clips: BedClipSpec[];
}

export interface BedsPlanSpec {
  assets: Record<string, string>;
  beds: BedSpec[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Validate a parsed plan.json. Throws naming the offending field (`beds[1].clips[0].repeat: …`). */
export function parseBedsPlan(raw: unknown): BedsPlanSpec {
  if (!isObj(raw)) throw new Error("plan must be a JSON object {assets, beds}");
  const { assets, beds } = raw;
  if (!isObj(assets) || Object.keys(assets).length === 0) throw new Error("assets: want an object of name → absolute .wav path");
  for (const [k, v] of Object.entries(assets)) if (typeof v !== "string" || !v) throw new Error(`assets.${k}: want a file path`);
  if (!Array.isArray(beds) || beds.length === 0) throw new Error("beds: want a non-empty array");
  const allowedBed = new Set(["at", "gapBefore", "anchor", "keyframes", "clips"]);
  const allowedClip = new Set(["asset", "repeat", "crossfade", "gain", "fadeIn", "fadeOut", "keyframes", "offset", "duration", "name"]);
  beds.forEach((b, i) => {
    const at = `beds[${i}]`;
    if (!isObj(b)) throw new Error(`${at}: want an object`);
    for (const k of Object.keys(b)) if (!allowedBed.has(k)) throw new Error(`${at}.${k}: unknown field`);
    if (typeof b.at === "number") {
      if (!nonNeg(b.at)) throw new Error(`${at}.at: want a time ≥ 0`);
    } else if (typeof b.at === "string") {
      if (!b.at.startsWith("word:")) parseTime(b.at);
    } else throw new Error(`${at}.at: want comp seconds, "m:ss.s" or "word:<w>#n"`);
    if (b.gapBefore !== undefined && !nonNeg(b.gapBefore)) throw new Error(`${at}.gapBefore: want seconds ≥ 0`);
    if (b.anchor !== undefined && b.anchor !== "each" && b.anchor !== "bed") throw new Error(`${at}.anchor: want "each" or "bed"`);
    if (!Array.isArray(b.clips)) throw new Error(`${at}.clips: want an array (empty opens only the gap)`);
    if (b.clips.length === 0 && !((b.gapBefore ?? 0) > 0)) throw new Error(`${at}: a bed with no clips needs gapBefore`);
    if (b.keyframes !== undefined) {
      if (!Array.isArray(b.keyframes)) throw new Error(`${at}.keyframes: want an array of {offset, value}`);
      b.keyframes.forEach((k, n) => {
        if (!isObj(k) || !nonNeg(k.offset) || !nonNeg(k.value)) throw new Error(`${at}.keyframes[${n}]: want {offset ≥ 0, value ≥ 0}`);
      });
      if (b.clips.some((c) => isObj(c) && c.keyframes !== undefined)) throw new Error(`${at}: keyframes on the bed and on its clips — use one or the other`);
    }
    b.clips.forEach((c, j) => {
      const ct = `${at}.clips[${j}]`;
      if (!isObj(c)) throw new Error(`${ct}: want an object`);
      for (const k of Object.keys(c)) if (!allowedClip.has(k)) throw new Error(`${ct}.${k}: unknown field`);
      if (typeof c.asset !== "string" || !(c.asset in assets)) throw new Error(`${ct}.asset: "${String(c.asset)}" is not in assets (${Object.keys(assets).join(", ")})`);
      if (c.repeat !== undefined && !(Number.isInteger(c.repeat) && (c.repeat as number) >= 1)) throw new Error(`${ct}.repeat: want an integer ≥ 1`);
      for (const k of ["crossfade", "gain", "fadeIn", "fadeOut", "offset", "duration"] as const) {
        if (c[k] !== undefined && !nonNeg(c[k])) throw new Error(`${ct}.${k}: want a number ≥ 0`);
      }
      if (c.duration !== undefined && !((c.duration as number) > 0)) throw new Error(`${ct}.duration: want > 0`);
      if (c.name !== undefined && typeof c.name !== "string") throw new Error(`${ct}.name: want a string`);
      if (c.keyframes !== undefined) {
        if (!Array.isArray(c.keyframes)) throw new Error(`${ct}.keyframes: want an array of {offset, value}`);
        c.keyframes.forEach((k, n) => {
          if (!isObj(k) || !nonNeg(k.offset) || !nonNeg(k.value)) throw new Error(`${ct}.keyframes[${n}]: want {offset ≥ 0, value ≥ 0}`);
        });
      }
    });
  });
  return raw as unknown as BedsPlanSpec;
}

// ─── Plan ─────────────────────────────────────────────────────────────────────

/** A registered asset: what a clip's `asset` name resolves to. */
export interface BedAsset {
  mediaRefId: string;
  /** Seconds (the mediaRef's audio duration). */
  duration: number;
  label: string;
}

/** One layer to lay, positioned relative to its bed's start. */
export interface PlannedLayer {
  asset: string;
  mediaRefId: string;
  name: string;
  /** Seconds from the bed's start. */
  at: number;
  offset: RefT;
  duration: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  keyframes: Keyframe[];
  /** e.g. "loop 2/5". */
  label: string;
}

export interface PlannedBed {
  index: number;
  spec: BedSpec;
  /** Composition time `at` resolved to, before any gap (for ordering + the report). */
  atTime: CompT;
  /** The start word when the bed is word-placed or has a gap. */
  word?: string;
  gap: PlayDur;
  anchorMode: "each" | "bed";
  layers: PlannedLayer[];
  /** Seconds the bed spans (last layer end − start). */
  length: PlayDur;
  warnings: string[];
}

export interface BedsPlan {
  comp: string;
  compositionId: string;
  beds: PlannedBed[];
}

/** Lay out a clip group: repeats, crossfades, outer fades, keyframes spread across the repeats. */
export function layoutClips(clips: BedClipSpec[], assets: Map<string, BedAsset>): { layers: PlannedLayer[]; length: number } {
  const layers: PlannedLayer[] = [];
  let start = 0;
  let end = 0;
  clips.forEach((c, ci) => {
    const asset = assets.get(c.asset);
    if (!asset) throw new Error(`clip ${ci}: asset "${c.asset}" is not registered`);
    const offset = asRef(c.offset ?? 0); // a time of the asset itself
    if (offset >= asset.duration) throw new Error(`clip ${ci}: offset ${offset} s is past the end of ${asset.label} (${asset.duration.toFixed(3)} s)`);
    const dur = c.duration ?? asset.duration - offset;
    if (offset + dur > asset.duration + 1e-3) throw new Error(`clip ${ci}: ${offset}+${dur} s runs past ${asset.label} (${asset.duration.toFixed(3)} s)`);
    const n = c.repeat ?? 1;
    const xf = c.crossfade ?? 0;
    if (xf * 2 > dur + EPS) throw new Error(`clip ${ci}: crossfade ${xf} s is more than half the ${dur.toFixed(3)} s clip`);
    const step = dur - xf;
    const groupLen = step * (n - 1) + dur;
    const kfs = [...(c.keyframes ?? [])].sort((a, b) => a.offset - b.offset);
    if (kfs.some((k) => k.offset > groupLen + EPS)) throw new Error(`clip ${ci}: a keyframe lies past the end of the clip group (${groupLen.toFixed(3)} s)`);
    for (let r = 0; r < n; r++) {
      const g0 = r * step;
      const fadeIn = r === 0 ? (c.fadeIn ?? 0) : xf;
      const fadeOut = r === n - 1 ? (c.fadeOut ?? 0) : xf;
      if (fadeIn + fadeOut > dur + EPS) throw new Error(`clip ${ci}: fades ${fadeIn}+${fadeOut} s don't fit the ${dur.toFixed(3)} s clip`);
      layers.push({
        asset: c.asset,
        mediaRefId: asset.mediaRefId,
        name: c.name ?? (n > 1 ? `${c.asset} ${r + 1}/${n}` : c.asset),
        at: round6(start + g0),
        offset,
        duration: dur,
        gain: c.gain ?? 1,
        fadeIn,
        fadeOut,
        keyframes: sliceKeyframes(kfs, g0, dur),
        label: n > 1 ? `${c.asset} ${r + 1}/${n}` : c.asset,
      });
    }
    end = start + groupLen;
    start = end - xf;
  });
  return { layers, length: round6(end) };
}

/** The keyframes of a group that fall in [g0, g0+dur], re-based to the repeat, with interpolated
 *  edge values so each repeat starts and ends where the group's automation is. */
export function sliceKeyframes(kfs: Keyframe[], g0: number, dur: number): Keyframe[] {
  if (kfs.length === 0) return [];
  const valueAt = (t: number): number => {
    if (t <= kfs[0].offset) return kfs[0].value;
    for (let i = 1; i < kfs.length; i++) {
      if (t <= kfs[i].offset) {
        const a = kfs[i - 1], b = kfs[i];
        return b.offset === a.offset ? b.value : a.value + ((t - a.offset) / (b.offset - a.offset)) * (b.value - a.value);
      }
    }
    return kfs[kfs.length - 1].value;
  };
  const inside = kfs.filter((k) => k.offset > g0 + EPS && k.offset < g0 + dur - EPS).map((k) => ({ offset: round6(k.offset - g0), value: k.value }));
  if (kfs.length === 1) return [{ offset: 0, value: kfs[0].value }];
  return [{ offset: 0, value: round6(valueAt(g0)) }, ...inside, { offset: round6(dur), value: round6(valueAt(g0 + dur)) }];
}

/** Resolve every bed's `at` against the composition as it is now and lay out its layers. Throws on
 *  anything ambiguous; nothing is applied. */
export function planBeds(project: ResolvedProject, compName: string, spec: BedsPlanSpec, assets: Map<string, BedAsset>): BedsPlan {
  const rc = findComp(project, compName);
  const comp = rc.composition.name ?? compName;
  const points = compAnchorPoints(project, rc);
  const gapPoints = compGapPoints(project, rc);
  const beds: PlannedBed[] = spec.beds.map((b, index) => {
    const warnings: string[] = [];
    const gap = b.gapBefore ?? 0;
    let atTime: CompT;
    let word: string | undefined;
    if (typeof b.at === "string" && b.at.startsWith("word:")) {
      const p = findWord(project, rc, b.at, gap > 0 ? gapPoints : points);
      atTime = p.time;
      word = `${p.word.bare}`;
    } else {
      atTime = typeof b.at === "number" ? asComp(b.at) : parseTime(b.at, asComp);
      if (atTime > rc.duration) throw new Error(`beds[${index}].at ${formatTimeHundredths(atTime)} is past the end of "${comp}" (${formatTimeHundredths(rc.duration)})`);
      if (gap > 0) {
        const p = nearestWordStart(points, atTime);
        if (Math.abs(p.time - atTime) > 0.5) warnings.push(`at ${formatTimeHundredths(atTime)} snapped ${Math.abs(p.time - atTime).toFixed(2)} s to the start of "${p.word.bare}" for the gap`);
        atTime = p.time;
        word = p.word.bare;
      }
    }
    const { layers, length } = layoutClips(b.clips, assets);
    if (b.keyframes?.length) {
      const kfs = [...b.keyframes].sort((x, y) => x.offset - y.offset);
      if (kfs.some((k) => k.offset > length + EPS)) throw new Error(`beds[${index}].keyframes: a keyframe lies past the end of the bed (${length.toFixed(3)} s)`);
      for (const l of layers) l.keyframes = sliceKeyframes(kfs, l.at, l.duration);
    }
    if (atTime + length > rc.duration + gap) warnings.push(`the bed runs ${(atTime + length - rc.duration - gap).toFixed(2)} s past the end of "${comp}"`);
    return { index, spec: b, atTime, word, gap, anchorMode: b.anchor ?? "each", layers, length, warnings };
  });
  // Overlapping beds are allowed (the layers just stack) but almost always a typo.
  const sorted = [...beds].sort((x, y) => x.atTime - y.atTime);
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i - 1];
    if (p.atTime + p.length > sorted[i].atTime) sorted[i].warnings.push(`starts inside bed ${p.index} (${formatTimeHundredths(p.atTime)}–${formatTimeHundredths(p.atTime + p.length)})`);
  }
  return { comp, compositionId: rc.composition.id, beds };
}

function nearestWordStart(points: AnchorPoint[], t: number): AnchorPoint {
  if (points.length === 0) throw new Error("no kept words to place a gap at");
  return points.reduce((best, p) => (Math.abs(p.time - t) < Math.abs(best.time - t) ? p : best));
}

// ─── Apply ────────────────────────────────────────────────────────────────────

export interface AppliedBed {
  bed: PlannedBed;
  /** The gap split, when there is one: the project it was built against and its edits. */
  split?: { pre: ResolvedProject; edits: Edit[]; pieces: ClipPiece[] };
  /** The layer edits (one `addMusicLayer` per layer) and the project they were built against. */
  pins: { pre: ResolvedProject; edits: Extract<Edit, { type: "addMusicLayer" }>[] };
  /** The project before it, and with it. */
  pre: ResolvedProject;
  after: ResolvedProject;
  /** Composition time the bed starts at in the project right after this bed (gap start). */
  start: number;
}

export interface BedsResult {
  project: ResolvedProject;
  applied: AppliedBed[];
}

/**
 * Run the plan. Beds go LATEST FIRST, so a gap opened by one bed never moves the composition time
 * a not-yet-placed bed was given in; layers already laid ride their anchor words (applyEdits
 * re-anchors pins by source time after every split). Per bed: one `applyEdits` for the split, then
 * one for its layers, anchored against the post-split composition. Pure.
 */
export function applyBedsPlan(project: ResolvedProject, plan: BedsPlan, opts?: { share?: boolean }): BedsResult {
  let cur = project;
  const applied: AppliedBed[] = [];
  const order = [...plan.beds].sort((x, y) => y.atTime - x.atTime || y.index - x.index);
  for (const bed of order) {
    const before = cur;
    let split: AppliedBed["split"];
    let base: LayerAnchor;
    let start: CompT;
    if (bed.gap > 0) {
      const rc = findComp(cur, plan.comp);
      const points = compGapPoints(cur, rc);
      const w = points.find((p) => Math.abs(p.time - bed.atTime) < 1e-4 && p.word.bare === bed.word);
      if (!w) throw new Error(`bed ${bed.index}: the start word "${bed.word}" at ${formatTimeHundredths(bed.atTime)} is gone`);
      const { edits, pieces, splitAt } = insertSpacerAtWord(rc, w, bed.gap);
      const pre = cur;
      cur = applyEdits(cur, edits, opts);
      split = { pre, edits, pieces };
      // The piece after the gap begins at the word: anchor its caret 0, nudge back over the gap.
      const after = findComp(cur, plan.comp);
      const ref = audioTauAt(rc.taus, w.tauIndex).audioSegment.mediaRefId;
      const i = after.taus.findIndex((t, k) => k > 0 && t.audioSegment?.mediaRefId === ref && Math.abs(t.audioSegment.offset - splitAt) < 1e-6 && !after.taus[k - 1].audioSegment?.mediaRefId);
      if (i < 0) throw new Error(`bed ${bed.index}: the piece after the gap is not in "${plan.comp}" after the split`);
      const caret = tauCompStarts(after.taus)[i];
      start = plus(caret, -bed.gap);
      base = { tauId: after.taus[i].id, tauIndex: i, location: 0, offsetFromBaseTime: nudgeOf(after, i, -bed.gap), anchorTime: caret, word: bed.word };
    } else {
      const rc = findComp(cur, plan.comp);
      start = bed.atTime;
      base = compTimeToAnchor(cur, rc, start);
    }

    const rc = findComp(cur, plan.comp);
    const points = compAnchorPoints(cur, rc);
    const edits = bed.layers.map((l, li): Extract<Edit, { type: "addMusicLayer" }> => {
      const t = plus(start, l.at);
      const a = bed.anchorMode === "bed" || li === 0 ? { ...base, offsetFromBaseTime: round6(base.offsetFromBaseTime + nudgeOf(rc, base.tauIndex, l.at)) } : compTimeToAnchor(cur, rc, t, points);
      return {
        type: "addMusicLayer",
        compositionId: plan.compositionId,
        anchorTauId: a.tauId,
        location: a.location,
        offsetFromBaseTime: a.offsetFromBaseTime,
        mediaRefId: l.mediaRefId,
        offset: l.offset,
        duration: l.duration,
        name: l.name,
        gain: l.gain,
        ...(l.fadeIn > 0 ? { fadeIn: l.fadeIn } : {}),
        ...(l.fadeOut > 0 ? { fadeOut: l.fadeOut } : {}),
        ...(l.keyframes.length > 0 ? { keyframes: l.keyframes } : {}),
        seed: `bed${bed.index}|layer${li}`,
      };
    });
    const pre = cur;
    cur = applyEdits(cur, edits, opts);
    applied.push({ bed, split, pins: { pre, edits }, pre: before, after: cur, start });
  }
  return { project: cur, applied };
}

// ─── Report ───────────────────────────────────────────────────────────────────

/** The dry-run report: per bed, where it starts and the gap; per layer, its comp span as it lands
 *  in the FINAL composition (anchors read back through `anchorToCompTime`), its anchor, gain, fades
 *  and automation. */
export function describeBeds(plan: BedsPlan, result: BedsResult): string[] {
  const lines: string[] = [];
  const rc = findComp(result.project, plan.comp);
  const points = compAnchorPoints(result.project, rc);
  const pins = (rc.composition.timeline.pins?.components ?? []) as { id: string; sceneId?: string; tauAnchor?: { tauId: string; location: number }; offsetFromBaseTime?: RecDur }[];
  for (const ab of [...result.applied].sort((x, y) => x.bed.index - y.bed.index)) {
    const b = ab.bed;
    const where = typeof b.spec.at === "string" && b.spec.at.startsWith("word:") ? `${b.spec.at} (${formatTimeHundredths(b.atTime)})` : `${formatTimeHundredths(b.atTime)}${b.word ? ` → "${b.word}"` : ""}`;
    lines.push(`bed ${b.index}  at ${where}  ${b.layers.length} layer(s), ${b.length.toFixed(2)} s  anchor=${b.anchorMode}`);
    if (ab.split) {
      lines.push(`  gap     ${b.gap.toFixed(2)} s of silence before "${b.word}" — clip split into ${ab.split.pieces.map((p) => (p.mediaRefId ? `[${p.offset.toFixed(2)}+${p.duration.toFixed(2)}]` : `[gap ${p.duration.toFixed(2)}]`)).join(" ")}`);
    }
    for (const w of b.warnings) lines.push(`  warn    ${w}`);
    for (const e of ab.pins.edits) {
      const sceneId = musicLayerSceneId(e);
      const c = pins.find((p) => p.sceneId === sceneId);
      const at = c?.tauAnchor;
      const t = at ? anchorToCompTime(result.project, rc, { ...at, offsetFromBaseTime: c.offsetFromBaseTime }, points) : NaN;
      const ti = at ? rc.taus.findIndex((x) => x.id === at.tauId) : -1;
      const word = at ? points.find((p) => p.tauId === at.tauId && p.location === at.location)?.word.bare : undefined;
      const fades = `fade ${(e.fadeIn ?? 0).toFixed(2)}/${(e.fadeOut ?? 0).toFixed(2)}`;
      const kf = e.keyframes?.length ? `  vol ${e.keyframes.map((k) => `${k.offset.toFixed(1)}:${k.value.toFixed(2)}`).join(" ")}` : "";
      lines.push(
        `  layer   "${e.name}" ${formatTimeHundredths(t)}–${formatTimeHundredths(t + e.duration)}  src ${e.offset.toFixed(2)}+${e.duration.toFixed(2)}  ` +
          `anchor tau #${ti} @${c?.tauAnchor?.location ?? "?"}${word ? ` "${word}"` : ""} ${e.offsetFromBaseTime >= 0 ? "+" : ""}${e.offsetFromBaseTime.toFixed(3)} s  gain ${(e.gain ?? 1).toFixed(2)}  ${fades}${kf}`,
      );
    }
  }
  lines.push(`pins on "${plan.comp}": ${pins.length}; pin scenes in document: ${(result.project.doc.pinScenes ?? []).length}; composition length ${formatTimeHundredths(rc.duration)}`);
  return lines;
}
