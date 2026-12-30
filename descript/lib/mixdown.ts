/**
 * mixdown.ts — the audio timeline Descript's own WAV export renders, rebuilt from the document.
 *
 * This is a port, not a design. Each step names the function in the app's bundle it copies
 * (descript/reference/web-bundles, prettified; the spec with the full citations is
 * docs/wav-export.md). The output feeds lib/audio/mixdown-render.ts, which plays it the way
 * the app's export engine does.
 *
 *   composition taus ─► one track per "layout" (34065.js `K`: a standard track, then one track
 *   per track scene of every sequence the comp uses, in first-use order)
 *     └─► each comp tau over a sequence becomes the track-scene clips under its range
 *         (34065.js `de`), cut clips lose the fade on the cut side; a struck comp tau is stepped
 *         over (34065.js `he`, `K`), and one with fades of its own hands them on (`Z`, `J`)
 *   ─► default 5 ms edge fades on every clip with no fade set (48883.js `wb`, A = 0.005):
 *         clip next to a clip → −5 ms (a crossfade), next to a gap or the end → +5 ms
 *   ─► per clip: the fade keyframes, and the clip stretched under a crossfade (2565.js `O`)
 *
 * Everything the app could do that this port has not been checked against (speed changes,
 * effects, pins, ducking, room tone, Studio Sound, a struck clip on a track, ...) is
 * REFUSED with a message rather than approximated — see `unsupported()` callers.
 */

import type { AudioSegment, DescriptDocument, Composition, Effect, MediaRef, SequenceScene, Tau } from "./types.js";
import { isTimedTau } from "./types.js";
import { isSpedSegment, renderedDuration } from "./coordinate-clock.js";

/** 76730.js `o3`: equal within 1/44100 s. */
const EPS = 1 / 44100;
export const approxEq = (a: number, b: number): boolean => a - b < EPS && a - b > -EPS;
const lt = (a: number, b: number) => a < b && !approxEq(a, b); // Tm
const le = (a: number, b: number) => a <= b || approxEq(a, b); // t7
const ge = (a: number, b: number) => a >= b || approxEq(a, b); // QK

/** 48883.js `A`: the default fade at every clip edge, seconds. */
export const DEFAULT_FADE = 0.005;

export interface Keyframe {
  /** media time, seconds */
  offset: number;
  value: number;
}

/** One clip as the export engine schedules it (2565.js `O` output). */
export interface MixClip {
  id: string;
  mediaRefId: string;
  assetGuid: string;
  /** timeline seconds (after crossfade stretch) */
  offset: number;
  /** media seconds where playback starts */
  mediaOffset: number;
  /** timeline seconds */
  duration: number;
  speed: number;
  gain: number;
  /** the "fades" volume effect, media time; empty = no fades */
  keyframes: Keyframe[];
  /** other volume curves on it, media time, each a gain of its own ahead of the fades */
  curves?: Keyframe[][];
}

export interface MixTrack {
  label: string;
  gain: number;
  clips: MixClip[];
}

export interface MixTimeline {
  compId: string;
  compName: string;
  /** seconds; the export renders ceil(duration × sampleRate) frames */
  duration: number;
  /** composition.gain (master) × superTau.gain (the script group) */
  masterGain: number;
  groupGain: number;
  tracks: MixTrack[];
}

interface GapSeg {
  type: "Gap";
  id: string;
  duration: number;
  offset: number;
}
interface ClipSeg extends Omit<GapSeg, "type"> {
  type: "Clip";
  ref: MediaRef;
  moff: number;
  mdur: number;
  gain: number;
  speed: number;
  fin?: number;
  fout?: number;
  /** the part of its composition tau's own fade that is over it, media time */
  curve?: Keyframe[];
}
type Seg = ClipSeg | GapSeg;

export class UnsupportedMix extends Error {}
export function unsupported(what: string): never {
  throw new UnsupportedMix(
    `export-wav: ${what} — not ported from the app's renderer yet (docs/wav-export.md → "Not ported"), refusing rather than guessing.`,
  );
}

type SequenceRef = MediaRef & { audio: { trackSceneIds: string[] } };
const isSequenceRef = (m: MediaRef | undefined): m is SequenceRef => Array.isArray(m?.audio?.trackSceneIds);

/** What a clip effect multiplies the clip's gain by, where that is one number for the whole clip: a
 *  volume with a single keyframe (the app holds it on both sides), or an effect that is off. Any
 *  other effect is undefined, and is refused. */
function constantVolume(e: Effect): number | undefined {
  if (e.isDisabled) return 1;
  if (e.type !== "volume" || e.keyframes.length !== 1) return undefined;
  const { value } = e.keyframes[0] as { value: unknown };
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The clip's own gain, with its constant volume in it. `checkTau` has refused every other effect. */
const clipGain = (a: AudioSegment): number =>
  (a.effects ?? []).reduce((g, e) => g * (constantVolume(e) ?? 1), a.gain ?? 1);

function checkTau(t: Tau, where: string): void {
  const a = t.audioSegment;
  if (!a) return;
  if (isSpedSegment(a)) unsupported(`speed-changed clip in ${where} (tau ${t.id}, speed ${a.speed}) — the app time-stretches with its Kali WSOLA`);
  if (a.effects?.some((e) => constantVolume(e) === undefined)) unsupported(`clip effects in ${where} (tau ${t.id})`);
  if (t.ignoreAlignment) unsupported(`ignoreAlignment tau in ${where} (tau ${t.id}) — the app merges these`);
  if ((a as unknown as Record<string, unknown>).enableRoomtone) unsupported(`room tone in ${where}`);
}

/** The fades set on a tau: `undefined` on a side is none set, and gets the default. */
interface Fades { fin?: number; fout?: number }
const fadesOf = (a: AudioSegment): Fades => {
  const f = (a.audioFades ?? {}) as { fadeInDuration?: number; fadeOutDuration?: number };
  return { fin: f.fadeInDuration, fout: f.fadeOutDuration };
};

/** 30335.js `EA`: the keyframes over [a, b], with one at each end that cuts a ramp; undefined when there is none. */
function cropKeyframes(keys: readonly Keyframe[], a: number, b: number): Keyframe[] | undefined {
  const out: Keyframe[] = [];
  let prev: Keyframe | undefined, before: Keyframe | undefined, after: Keyframe | undefined;
  const step = (k: Keyframe, added: boolean): void => {
    const cut = (at: number): void => {
      if (prev && prev.offset < at && k.offset > at && !approxEq(prev.value, k.value)) {
        out.push({ offset: at, value: prev.value + (k.value - prev.value) * ((at - prev.offset) / (k.offset - prev.offset)) });
      }
    };
    cut(a);
    cut(b);
    if (!added && ((a <= k.offset && k.offset < b) || approxEq(a, k.offset) || approxEq(b, k.offset))) out.push(k);
    if (le(k.offset, a)) before = k;
    else if (ge(k.offset, b)) after = k;
    prev = k;
  };
  if (keys.length > 0 && keys[0].offset > a) step({ ...keys[0], offset: a }, true);
  for (const k of keys) {
    step(k, false);
    if (k.offset > b) break;
  }
  const last = prev;
  if (last && last.offset < b) step({ ...last, offset: b }, true);
  if (out.length > 0) return out;
  const [x, y] = [before, after];
  if (!x || !y || !approxEq(x.value, y.value)) return undefined;
  return keys[0].offset < a ? [{ ...x, offset: a }] : [{ ...y, offset: b }];
}

/** 34065.js `J`/`X`: what a composition tau's fades above zero do to one track clip under it, which plays the
 *  sequence from `from` to `to`. A curve and not a fade of the clip, whose own edges keep theirs. */
function curveOver(tau: Fades & { off: number; dur: number }, g: ClipSeg, from: number, to: number): Keyframe[] | undefined {
  const { fin = 0, fout = 0, off, dur } = tau;
  const end = off + dur;
  const keys: Keyframe[] = [];
  if (fin > 0 && !approxEq(off, off + fin)) keys.push({ offset: off, value: 0 }, { offset: off + fin, value: 1 });
  if (fout > 0 && !approxEq(end - fout, end)) keys.push({ offset: end - fout, value: 1 }, { offset: end, value: 0 });
  if (keys.length === 0) return undefined;
  // 78561.js `X$`: a crossfade of the clip's own reaches past it
  const cropped = cropKeyframes(keys, from + Math.min(0, g.fin ?? 0), to - Math.min(0, g.fout ?? 0));
  // 30335.js `pg`, `D8`
  const shift = g.moff - from;
  const moved = approxEq(shift, 0) ? cropped : cropped?.map((k) => ({ ...k, offset: k.offset + shift })).filter((k) => k.offset >= 0);
  return moved?.some((k) => k.value !== 1) ? moved : undefined;
}

/** 34065.js `Z`: a crossfade (below zero) of the composition tau is the clip's own where their edges meet. */
function crossfadesOf(tau: Fades & { off: number; dur: number }, g: ClipSeg, from: number, to: number): void {
  if (tau.fin !== undefined && tau.fin < 0 && approxEq(tau.off, from)) g.fin = tau.fin;
  if (tau.fout !== undefined && tau.fout < 0 && approxEq(tau.off + tau.dur, to)) g.fout = tau.fout;
}

/** The simple timeline of a track scene (34065.js `he` for a scene whose taus are raw media). */
function sceneSegments(scene: SequenceScene, refs: Map<string, MediaRef>): Seg[] {
  const segs: Seg[] = [];
  const taus = scene.timeline.superTau.taus;
  for (const t of taus) {
    if (t.isBlocked) unsupported(`blocked tau in track "${scene.name}"`);
    if (!t.audioSegment) continue;
    checkTau(t, `track "${scene.name}"`);
    const a = t.audioSegment;
    const u = renderedDuration(a);
    const ref = a.mediaRefId ? refs.get(a.mediaRefId) : undefined;
    if (ref && ref.audio && !isSequenceRef(ref)) {
      segs.push({
        type: "Clip", id: t.id, offset: 0, duration: u, ref,
        moff: a.offset, mdur: u * (a.speed ?? 1), gain: clipGain(a), speed: a.speed ?? 1,
        ...fadesOf(a),
      });
    } else {
      segs.push({ type: "Gap", id: t.id, offset: 0, duration: u });
    }
  }
  let o = 0;
  for (const s of segs) {
    s.offset = o;
    o += s.duration;
  }
  return segs;
}

/** 34065.js `de`: the track-scene segments under one comp tau's sequence range, with the tau's own fades. */
function sliceTrack(segs: Seg[], off: number, dur: number, gain: number, fades: Fades): Seg[] {
  const tau = { ...fades, off, dur };
  const a = off;
  const c = off + dur;
  const out: Seg[] = [];
  let r = 0;
  for (const g0 of segs) {
    // 85783.js `C4` with `j4`: strict overlap
    if (!(g0.offset < c && g0.offset + g0.duration > a)) continue;
    const g = { ...g0 };
    if (ge(g.offset, a) && le(g.offset + g.duration, c)) {
      if (g.type === "Clip") {
        g.curve = curveOver(tau, g, g.offset, g.offset + g.duration);
        crossfadesOf(tau, g, g.offset, g.offset + g.duration);
      }
      out.push(g);
      r += g.duration;
      continue;
    }
    // 78561.js `qE` clamp
    const no = Math.max(a, g.offset);
    const ne = Math.min(g.offset + g.duration, c);
    const nd = Math.max(ne, no) - no;
    if (g.type === "Clip") {
      const e = g.speed;
      let cutStart = false;
      let cutEnd = false;
      if (no > g.offset) {
        g.moff = g.moff + (no - g.offset) * e;
        cutStart = true;
      }
      if (nd < g.duration) {
        g.mdur = nd * e;
        if (lt(no + nd, g.offset + g.duration)) cutEnd = true;
      }
      if (cutStart) g.fin = undefined;
      if (cutEnd) g.fout = undefined;
      crossfadesOf(tau, g, no, no + nd);
      g.curve = curveOver(tau, g, no, no + nd);
    }
    g.duration = nd;
    out.push(g);
    r += nd;
  }
  if (lt(r, dur)) out.push({ type: "Gap", id: "spacer", offset: 0, duration: dur - r });
  for (const g of out) if (g.type === "Clip" && gain !== 1) g.gain = g.gain * gain;
  return out;
}

/** 48883.js `wb`/`R`: default fades on every clip edge that has none. */
function defaultFades(segs: Seg[], A = DEFAULT_FADE): void {
  let prev: Seg | undefined;
  segs.forEach((s, k) => {
    if (s.type === "Clip") {
      if (s.fin === undefined) s.fin = prev ? -A : A;
      if (s.fout === undefined) {
        const nx = segs[k + 1];
        s.fout = nx?.type === "Clip" ? -A : A;
      }
      prev = s;
    } else prev = undefined;
  });
}

/** 2565.js `O` (legacyCrossfades false, not room tone): fade keyframes + crossfade stretch. */
function scheduleClip(s: ClipSeg, assetGuid: string): MixClip {
  let t = s.offset;
  let dur = s.duration;
  let n = s.moff;
  let h = s.mdur;
  const y = s.speed; // ÷ parentSpeed (1)
  const k: Keyframe[] = [];
  const v = s.fin;
  const b = s.fout;
  if (v !== undefined && !approxEq(v, 0)) {
    const e = Math.abs(v);
    const i = e * y;
    if (v < 0) {
      k.push({ offset: n - i, value: 0 }, { offset: n + i, value: 1 });
      t -= e;
      dur += e;
      n -= i;
      h += i;
    } else k.push({ offset: n, value: 0 }, { offset: n + i, value: 1 });
  }
  if (b !== undefined && !approxEq(b, 0)) {
    const e = Math.abs(b);
    let tt = e * y;
    if (b < 0) {
      h += tt;
      dur += e;
      tt *= 2;
    }
    k.push({ offset: n + h - tt, value: 1 }, { offset: n + h, value: 0 });
  }
  return { id: s.id, mediaRefId: s.ref.id, assetGuid, offset: t, mediaOffset: n, duration: dur, speed: y, gain: s.gain, keyframes: k, ...(s.curve ? { curves: [s.curve] } : {}) };
}

/** Build the export timeline for one composition. Throws UnsupportedMix for anything unported. `speechOnly`: what is
 *  pinned to it is left out, for a caller that lays the music itself (music-mix.ts) or wants the voice alone. */
export function buildMixTimeline(doc: DescriptDocument, comp: Composition, { speechOnly = false }: { speechOnly?: boolean } = {}): MixTimeline {
  const refs = new Map(doc.mediaLibrary.mediaRefs.map((m) => [m.id, m]));
  const scenes = new Map((doc.sequenceScenes ?? []).map((s) => [s.id, s]));
  const tl = comp.timeline;
  if (!speechOnly && (tl.pins?.components?.length ?? 0) > 0) unsupported("pinned layers (pins)");
  if (comp.effects && comp.effects.length > 0) unsupported("composition effects");
  if (tl.superTau.effects && tl.superTau.effects.length > 0) unsupported("script-track effects");
  if ((comp as unknown as Record<string, unknown>).duckingParameters) unsupported("audio ducking");
  if (comp.isSoloed) unsupported("a soloed composition");
  const muted = Boolean(comp.isMuted);
  // 34065.js `he`, `K`: a struck clip takes no time, and is no neighbour to fade with
  const heard = tl.superTau.taus.filter((t) => !t.isBlocked);
  const taus = heard.filter(isTimedTau);
  for (const t of heard) checkTau(t, "the composition");

  // 34065.js `K`: standard + each track scene of each sequence, first-use order
  type Layout = { seqRef: SequenceRef; sceneId: string } | null;
  const layouts: Layout[] = [null];
  const seen = new Set<string>();
  for (const t of taus) {
    const ref = t.audioSegment.mediaRefId ? refs.get(t.audioSegment.mediaRefId) : undefined;
    if (isSequenceRef(ref)) {
      for (const sceneId of ref.audio.trackSceneIds) {
        if (seen.has(sceneId)) continue;
        seen.add(sceneId);
        layouts.push({ seqRef: ref, sceneId });
      }
    }
  }


  const tracks: MixTrack[] = [];
  let duration = 0;
  for (const lay of layouts) {
    /** the track this layout plays: its clips laid out once, however often the composition cuts to it */
    let track: { scene: SequenceScene; seqRefId: string; soloGate: boolean; segs: Seg[] } | null = null;
    if (lay) {
      const scene = scenes.get(lay.sceneId);
      if (!scene) throw new Error(`track scene ${lay.sceneId} missing from the document`);
      if (scene.effects && scene.effects.length > 0) unsupported(`track effects on "${scene.name}"`);
      if (scene.timeline.superTau.effects?.length) unsupported(`effects on track "${scene.name}"`);
      if ((scene as unknown as Record<string, unknown>).duckingParameters) unsupported(`ducking on "${scene.name}"`);
      const siblings = lay.seqRef.audio.trackSceneIds.map((id) => scenes.get(id));
      track = { scene, seqRefId: lay.seqRef.id, soloGate: siblings.length > 1 && siblings.some((s) => s?.isSoloed), segs: sceneSegments(scene, refs) };
    }
    const segs: Seg[] = [];
    for (const t of taus) {
      const a = t.audioSegment;
      const u = renderedDuration(a);
      const ref = a.mediaRefId ? refs.get(a.mediaRefId) : undefined;
      if (track && ref && ref.id === track.seqRefId) {
        // 34065.js `de`: a = muted / soloed-out track → 0, else the tau's gain
        const g = track.scene.isMuted || (track.soloGate && !track.scene.isSoloed) ? 0 : muted ? 0 : clipGain(a);
        segs.push(...sliceTrack(track.segs, a.offset, u * (a.speed ?? 1), g, fadesOf(a)));
      } else if (!track && ref && ref.audio && !isSequenceRef(ref)) {
        // loose media straight on the composition
        segs.push({
          type: "Clip", id: t.id, offset: 0, duration: u, ref,
          moff: a.offset, mdur: u * (a.speed ?? 1), gain: muted ? 0 : clipGain(a), speed: a.speed ?? 1, ...fadesOf(a),
        });
      } else {
        segs.push({ type: "Gap", id: t.id, offset: 0, duration: u });
      }
    }
    let o = 0;
    for (const s of segs) {
      s.offset = o;
      o += s.duration;
    }
    duration = Math.max(duration, o);
    defaultFades(segs);
    const clips: MixClip[] = [];
    for (const s of segs) {
      if (s.type !== "Clip") continue;
      const { ref } = s;
      if (!ref.assetGuid) throw new Error(`media ${ref.displayName ?? ref.id} has no assetGuid — not an uploaded asset`);
      if (s.gain <= 0) continue; // 2565.js `Y.isMuted`: a clip with gain ≤ 0 never plays
      clips.push(scheduleClip(s, ref.assetGuid));
    }
    tracks.push({ label: track ? `${track.scene.name}` : "standard", gain: track?.scene.gain ?? 1, clips });
  }
  return {
    compId: comp.id,
    compName: comp.name ?? "?",
    duration,
    masterGain: comp.gain ?? 1,
    groupGain: tl.superTau.gain ?? 1,
    tracks,
  };
}
