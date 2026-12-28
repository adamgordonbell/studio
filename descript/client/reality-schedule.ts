/**
 * reality-schedule.ts — comp-time window → client play schedule.
 *
 * The PURE core of client-side reality playback: maps a composition-time window
 * [c0,c1] through the locally-derived view segments (the same V.segs the fold paints)
 * to per-track source spans, laid out exactly the way the server's renderCompWindow +
 * concatWithXfade would render them. No DOM, no fetch, no AudioContext — unit-tested
 * in Gate 1 (test/reality-schedule.test.ts) and PCM-proven against the /audio oracle
 * in Gate 2 (test/fst-reality-audio.spec.ts).
 *
 * Server parity notes (normative source: cli/fst-serve.ts renderCompWindow +
 * lib/audio/buffer-math.ts concatWithXfade — read those before "fixing" this):
 *  - The server assembles one chunk per playable seg overlapping the window (kept →
 *    per-track seq-aligned reads summed at 1/√N; silence → zeros), then joins chunks
 *    with an OVERLAPPING 5ms equal-power crossfade: each join SHRINKS the output by
 *    5ms. The schedule mirrors that by pulling every post-join chunk 5ms left and
 *    setting explicit xfadeOut/xfadeIn, so PreviewPlayer's sequential cos/sin ramps
 *    land on top of each other — the same math, sample for sample.
 *  - A cut is structurally ABSENT (unlike the preview's redact-as-dip): silence segs
 *    advance the clock but emit no slice; excised source time simply isn't there.
 *  - Tau gain is IGNORED, because renderCompWindow ignores it. Don't "fix" it here:
 *    if the server ever honors gain, Gate 2 breaks and both sides move together.
 *  - A pause is silence here as it is in /audio. The room heard under it goes on after the mix
 *    (room-under.ts, at the places deadSpans gives), so it is no part of this parity.
 *  - `eligible=false` routes the window to the /audio fallback (with awaitServerTruth
 *    exactly as today). Ineligible: any speed≠1 slice (Web Audio playbackRate
 *    pitch-shifts; the server also renders sped chunks unresampled), a window mixing
 *    refs (per-ref mix gain + cross-ref joins aren't modeled — rare; revisit only if
 *    profiling says it matters), any chunk shorter than the 5ms xfade (the server
 *    then skips the overlap mid-stream in a way per-track fades can't express), or a
 *    ref with no known lanes to fetch.
 *
 * srcOffset in the returned slices is ABSOLUTE in the ref's clock (the /audition
 * s0/s1 coordinate). Rebase against the fetched buffer's start (rebaseWindowSlices)
 * before handing the slices to buildPreviewSchedule.
 */

import type { CompT, RefT } from "../lib/clock-types.js";
import type { TrackWindowSlices, WindowSlice } from "./preview-schedule.js";
import { bufferKey } from "./preview-schedule.js";
import { DEAD_MIN_S } from "../lib/audio/room-fill.js";
import { isSpedSegment, compose, outEnd, type TrackSeg } from "../lib/coordinate-clock.js";

/** The seg fields realityWindow reads — a structural subset of
 *  the shared ViewSegment. Times: outStart/outEnd comp clock; sourceStart ref clock. */
export interface RealitySeg {
  type: string;
  playable?: boolean;
  sourceId?: string;
  sourceStart?: RefT;
  outStart?: CompT;
  outEnd?: CompT;
  speed?: number;
}

export interface FetchSpan {
  ref: string;
  s0: number;
  s1: number;
}

export interface RealityWindow {
  windowSlices: TrackWindowSlices[]; // srcOffset ABSOLUTE in the ref clock (see header)
  windowDur: number; // schedule seconds: window coverage minus 5ms per join
  trackCount: number; // lanes of the window's (single) ref — the 1/√N mix scale
  fetchSpans: FetchSpan[]; // per-ref source span the lanes must cover
  seamTimes: number[]; // schedule-time cut-join centers (kept↔kept), for Gate 2's click detector
  eligible: boolean;
  reason?: string; // why ineligible (routing diagnostics)
}

export const REALITY_XFADE = 0.005; // concatWithXfade's seam width — the server constant

interface Chunk {
  kind: "audio" | "silence";
  ref?: string;
  ss?: number; // absolute ref-clock source start (audio only)
  dur: number; // output seconds (speed gated to 1, so source seconds too)
}

function ineligible(reason: string): RealityWindow {
  return { windowSlices: [], windowDur: 0, trackCount: 0, fetchSpans: [], seamTimes: [], eligible: false, reason };
}

/**
 * Map a comp-time window [c0,c1] through derived view segments to a per-track play
 * schedule. Pure; deterministic; returns eligible=false rather than guessing.
 */
export function realityWindow(
  segs: readonly RealitySeg[],
  refTracks: Record<string, string[]>,
  c0: number,
  c1: number,
): RealityWindow {
  if (!(c1 > c0)) return ineligible("empty window");

  // 1. chunk walk — one chunk per playable seg overlapping the window, in comp order
  // (mirrors renderCompWindow's clamp: a = max(c0,outStart), b = min(c1,outEnd)).
  const chunks: Chunk[] = [];
  for (const s of segs) {
    if (!s || !s.playable) continue;
    if (s.outStart == null || s.outEnd == null) continue;
    const a = Math.max(c0, s.outStart);
    const b = Math.min(c1, s.outEnd);
    if (b <= a) continue;
    if (s.type === "silence") {
      chunks.push({ kind: "silence", dur: b - a });
    } else {
      if (isSpedSegment(s)) return ineligible("speed");
      if (s.sourceId == null || s.sourceStart == null) return ineligible("unsourced seg");
      chunks.push({ kind: "audio", ref: s.sourceId, ss: s.sourceStart + (a - s.outStart), dur: b - a });
    }
  }

  const audio = chunks.filter((c) => c.kind === "audio");
  const refs = new Set(audio.map((c) => c.ref as string));
  if (refs.size > 1) return ineligible("multi-ref");
  // Sub-xfade chunks: the server then skips the overlap at that join mid-stream
  // (concatWithXfade's length guard) in a way per-track fades can't mirror.
  if (chunks.some((c) => c.dur < REALITY_XFADE)) return ineligible("sub-xfade chunk");

  const ref = refs.size === 1 ? (audio[0].ref as string) : null;
  const laneNames = ref ? (refTracks[ref] ?? []) : [];
  if (ref && laneNames.length === 0) return ineligible("no lanes");

  // 2. layout — cursor walk with the 5ms overlap shrink at every join, explicit
  // fades mirroring the server's crossfade into/out of whatever adjoins.
  const slices: WindowSlice[] = [];
  const seamTimes: number[] = [];
  let cur = 0;
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    let xfadeIn = 0;
    if (i > 0) {
      cur -= REALITY_XFADE; // the join overlap: this chunk starts under the previous one's tail
      xfadeIn = REALITY_XFADE;
      const prev = chunks[i - 1];
      if (prev.kind === "audio" && slices.length > 0) slices[slices.length - 1].xfadeOut = REALITY_XFADE;
      if (prev.kind === "audio" && ch.kind === "audio") seamTimes.push(cur + REALITY_XFADE / 2);
    }
    if (ch.kind === "audio") {
      slices.push({ srcOffset: ch.ss as number, destTime: cur, dur: ch.dur, speed: 1, xfadeIn, xfadeOut: 0 });
    }
    cur += ch.dur;
  }
  const windowDur = cur;

  // 3. per-track fan-out — co-timed lanes share the slice geometry (the /audition
  // per-lane reads are sequence-aligned), each track its own array instances.
  const windowSlices: TrackWindowSlices[] = ref
    ? laneNames.map((_, k) => ({
        trackIdx: k,
        bufferKey: bufferKey(ref, k),
        slices: slices.map((sl) => ({ ...sl })),
      }))
    : [];

  const fetchSpans: FetchSpan[] = ref
    ? [
        {
          ref,
          s0: Math.min(...audio.map((c) => c.ss as number)),
          s1: Math.max(...audio.map((c) => (c.ss as number) + c.dur)),
        },
      ]
    : [];

  return {
    windowSlices,
    windowDur,
    trackCount: laneNames.length,
    fetchSpans,
    seamTimes,
    eligible: true,
  };
}

/** A window does not end in a pause or this near one, in seconds: the pause would get its room in two pieces. */
const CLEAR_S = 0.02;
/** How far back into the clip before the pause it ends then, and the least of a window that leaves. */
const BACK_S = 0.5, LEAST_S = 1;

/** Where the window from `c0` ends: `win` seconds on, or sooner where the comp goes over to another recording.
 *  A window that plays one recording has a schedule here; one that plays two has to come from the server.
 *  Sooner too where it would end in a pause: then it ends inside the clip before it, where the sound runs on. */
export function windowEnd(segs: readonly RealitySeg[], c0: number, total: number, win: number): number {
  const c1 = Math.min(total, c0 + win);
  let ref: string | null = null, before: { from: number; to: number } | null = null, end = c1;
  for (const s of segs) {
    if (!s || !s.playable || s.outStart == null || s.outEnd == null || s.outEnd <= c0) continue;
    if (s.type === "silence") {
      if (c1 < total && before && s.outStart - CLEAR_S < c1 && c1 < s.outEnd + CLEAR_S) {
        const back = before.to - Math.min(BACK_S, (before.to - before.from) / 2);
        if (back >= c0 + LEAST_S) end = back;
      }
      continue;
    }
    if (s.sourceId == null) continue;
    if (s.outStart >= c1) break;
    if (ref !== null && s.sourceId !== ref) return s.outStart;
    ref = s.sourceId;
    before = { from: Math.max(c0, s.outStart), to: s.outEnd };
  }
  return end;
}

/** Where no lane plays, in seconds into the window: a pause of the composition, or a place where every track is
 *  muted at once. One lane still playing, however quiet, is not one. For a window mapped to raw (mapWindowToRaw),
 *  as the mutes are in that hop. Shorter than DEAD_MIN_S is over before it is heard. */
export function deadSpans(rw: RealityWindow): [from: number, to: number][] {
  const plays = rw.windowSlices.flatMap((tw) => tw.slices).map((sl) => ({ from: sl.destTime, to: sl.destTime + sl.dur / sl.speed })).sort((a, b) => a.from - b.from);
  const out: [number, number][] = [];
  let at = 0;
  for (const p of [...plays, { from: rw.windowDur, to: rw.windowDur }]) {
    if (p.from - at >= DEAD_MIN_S) out.push([at, p.from]);
    at = Math.max(at, p.to);
  }
  return out;
}

/** Rebase absolute ref-clock srcOffsets onto a fetched buffer starting at `base`. */
export function rebaseWindowSlices(windowSlices: TrackWindowSlices[], base: number): TrackWindowSlices[] {
  return windowSlices.map((tw) => ({
    ...tw,
    slices: tw.slices.map((sl) => ({ ...sl, srcOffset: sl.srcOffset - base })),
  }));
}

// ─── Handoff C: the seq→raw clock hop ────────────────────
//
// realityWindow's slices read the ref's SEQUENCE clock — the coordinate
// /audition?track=i renders by playing the track SCENE (readSeqWindow). Under raw
// immutable pages (/audition?track=i&raw=1 — file PCM, label clock, no taus) the
// client applies the scene itself: map each lane's seq-clock slices through THAT
// lane's resolved scene segs into raw-clock slices. Lane edits (redact/restore/
// spread) then change only this mapping — the page bytes are immutable forever.
//
// Server parity (normative: fst-serve.ts readSeqWindow): scene joins are SAMPLE
// PLACEMENT, no fades — so split points inside a slice get explicit ZERO fades
// (the parts are what the scene renders contiguously; any fade would dip audio the
// scene path plays clean). Spacer/blocked/cut spans emit NO slice — readSeqWindow
// leaves those samples at zero, and an unscheduled span is exactly zero. A lane
// whose scene resolves to NO audio segs plays NOTHING (readSeqWindow's silence
// guard) — identity is ONLY the standalone-ref convention, encoded here as a
// `null` scene (never as an empty one; the empty case is all-blocked = silence).

/** One piece of a lane's track, as the track clock has it. */
export type SceneSeg = TrackSeg;

/** Per-ref, per-lane resolved scenes. `null` lane = identity (standalone-ref
 *  convention: raw time == seq time); `[]` = all-blocked (plays nothing). */
export type RefScenes = Record<string, (SceneSeg[] | null)[]>;

/** The server's render grid (PEAKS_CACHE_SR). readSeqWindow places every slice on
 *  this grid — dest offset by round(), source read from floor() — so two lanes'
 *  bleed (near-cancelling crosstalk at ~−40dB) keeps its exact cancellation depth
 *  in the mix. Raw slices quantize to the SAME grid: a fractional-sample Web Audio
 *  start would sub-sample-shift one lane against another (found by Gate 2: a lane
 *  split at a redact hole while the other ran through drifted the bleed residual
 *  ~9dB). On-grid values pass through unchanged. */
export const RENDER_SR = 16000;

/**
 * Map ONE lane's seq-clock slices (srcOffset ABSOLUTE on the ref's sequence clock)
 * through that lane's resolved scene into raw-clock slices (srcOffset ABSOLUTE on
 * the raw file clock), sample-quantized to the server's render grid (RENDER_SR).
 * Pure; splits at scene-seg boundaries with explicit zero fades; scene gaps
 * (spacers/cuts) emit no slice. Slice fades survive only on the part that carries
 * that edge of the original slice.
 */
export function mapLaneToRaw(slices: WindowSlice[], scene: SceneSeg[] | null): WindowSlice[] {
  const EPS = 1e-9;
  // readSeqWindow's arithmetic, mirrored: content from floor(src·sr), placed at
  // round(dest·sr), length floor(end·sr)−floor(start·sr).
  const q = (raw0: number, raw1: number, dest: number, speed: number, xfadeIn: number, xfadeOut: number): WindowSlice | null => {
    const f0 = Math.floor(raw0 * RENDER_SR);
    const dur = (Math.floor(raw1 * RENDER_SR) - f0) / RENDER_SR;
    if (dur <= 0) return null;
    return { srcOffset: f0 / RENDER_SR, destTime: Math.round(dest * RENDER_SR) / RENDER_SR, dur, speed, xfadeIn, xfadeOut };
  };
  const out: WindowSlice[] = [];
  for (const sl of slices) {
    const q0 = sl.srcOffset;
    const q1 = sl.srcOffset + sl.dur;
    if (scene === null) {
      const s = q(q0, q1, sl.destTime, sl.speed, sl.xfadeIn ?? 0, sl.xfadeOut ?? 0);
      if (s) out.push(s);
      continue;
    }
    for (const p of compose<number, number, number>([{ outStart: sl.destTime, srcStart: q0, srcEnd: q1, speed: sl.speed }], scene)) {
      const s = q(
        p.srcStart,
        p.srcEnd,
        p.outStart,
        p.speed,
        p.outStart - sl.destTime <= EPS ? (sl.xfadeIn ?? 0) : 0,
        sl.destTime + sl.dur / sl.speed - outEnd(p) <= EPS ? (sl.xfadeOut ?? 0) : 0,
      );
      if (s) out.push(s);
    }
  }
  return out;
}

/**
 * Map a whole RealityWindow (seq-clock, lanes sharing one slice geometry) into its
 * raw-clock form: each lane through ITS OWN scene. After this, lanes differ — a
 * track redact is a hole in one lane's slices while the others play through it.
 * fetchSpans becomes the union RAW span (diagnostics; paging derives from slices).
 * Ineligible windows pass through untouched. A ref present in the window but
 * absent from `scenes` is refused (eligible=false) rather than guessed — a real
 * track mapped as identity would displace its audio to raw source time.
 */
export function mapWindowToRaw(rw: RealityWindow, scenes: RefScenes): RealityWindow {
  if (!rw.eligible || rw.windowSlices.length === 0) return rw;
  const ref = rw.fetchSpans[0]?.ref;
  const laneScenes = ref != null ? scenes[ref] : undefined;
  if (!laneScenes) return ineligible("no scenes");
  // NB: `undefined` (lane index missing) collapses to [] (silence — the safe side);
  // `null` (standalone identity) must survive — `??` would silence identity lanes.
  const windowSlices: TrackWindowSlices[] = rw.windowSlices.map((tw) => ({
    ...tw,
    slices: mapLaneToRaw(tw.slices, laneScenes[tw.trackIdx] === undefined ? [] : laneScenes[tw.trackIdx]),
  }));
  let s0 = Infinity;
  let s1 = -Infinity;
  for (const tw of windowSlices) {
    for (const sl of tw.slices) {
      s0 = Math.min(s0, sl.srcOffset);
      s1 = Math.max(s1, sl.srcOffset + sl.dur);
    }
  }
  const fetchSpans: FetchSpan[] = ref != null && s0 < s1 ? [{ ref, s0, s1 }] : [];
  return { ...rw, windowSlices, fetchSpans };
}
