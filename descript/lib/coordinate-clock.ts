/**
 * coordinate-clock.ts — the time-coordinate core.
 *
 * Translates a container's taus into a lazy playlist of source ranges (`Seg[]`),
 * and slices / point-maps that playlist. Pure coordinates: no audio, no words, no
 * payload. Consumers turn `Seg`s into artifacts via a `Reader<T>` that lives in
 * audio/ or text/ — this module imports none of them, so it sits at lib/ root and
 * both concern dirs can import it without tripping the boundary lint.
 *
 * Three nested clocks (track ← sequence ← composition — docs/coordinate-system.md); a "container" is a track
 * or a composition. Its taus map ITS OWN clock (the OUTPUT clock) to the REF clock
 * its taus point into (called `src` here — RELATIVE: track time for a track's taus, sequence
 * time for a composition's). `resolve` builds the map; `clip`/`toSource`/`toOutput`
 * query it. Not generic over levels — you build one per container and compose two
 * by hand for the full comp→source hop.
 *
 * The arithmetic mirrors `resolve-formatted-words.ts`'s `buildTauPositionMap` +
 * the three transforms, including speed and the EPS/half-open conventions.
 */

import type { Tau, TrackTau } from "./types.js";
import { earlier, later, plus, type CompT, type RefT, type SeqT, type TrackT } from "./clock-types.js";

const EPS = 0.001;

/**
 * One play-instruction. Output `[outStart, outEnd(s))` plays `refId` over
 * `[srcStart, srcEnd)` of its recording, at `speed` (>1 = faster, shorter output).
 * Output length is `(srcEnd - srcStart) / speed`, NOT `srcEnd - srcStart`.
 * `Out` and `Src` name the two clocks: `TrackSeg` for a track's clips, `CompSeg` for a composition's.
 */
export interface Seg<Out extends number = number, Src extends number = number> {
  outStart: Out;
  refId: string;
  srcStart: Src;
  srcEnd: Src;
  speed: number;
}
/** A piece of a recording as its track plays it: sequence time ← track time. */
export type TrackSeg = Seg<SeqT, TrackT>;
/** A piece of a clip's media as a composition plays it: composition time ← the clip's clock. */
export type CompSeg = Seg<CompT, RefT>;

/** End of a seg on the OUTPUT clock. */
export function outEnd<Out extends number>(s: Seg<Out>): Out {
  return outOf(s, s.srcEnd);
}
/** An instant of the piece's source, on its OUTPUT clock. Not clamped to the piece. */
export function outOf<Out extends number, Src extends number>(s: Seg<Out, Src>, src: NoInfer<Src>): Out {
  return (s.outStart + (src - s.srcStart) / s.speed) as Out;
}
/** An instant of the piece's output, on its SOURCE clock. Not clamped to the piece. */
export function srcOf<Out extends number, Src extends number>(s: Seg<Out, Src>, out: NoInfer<Out>): Src {
  return (s.srcStart + (out - s.outStart) * s.speed) as Src;
}

/** The clock a clip's media runs on, by the clock its container plays on: a track (sequence time)
 *  cites recordings; a composition's clips cite a sequence or a recording. */
export type SrcUnder<Out extends SeqT | CompT> = Out extends SeqT ? TrackT : RefT;

/**
 * Where an instant of a clip's media falls as its container plays: `start` is where the clip starts
 * there (`trackTauStarts` / `tauCompStarts`). Not clamped to the clip: a caller that clamps says so.
 */
export function clipOut<Out extends SeqT | CompT>(a: { offset: RefT; speed?: number }, start: Out, t: SrcUnder<NoInfer<Out>>): Out {
  const from: number = a.offset;
  return (start + (t - from) / (a.speed || 1)) as Out;
}

/** The way back: which instant of its media a clip plays at `out`. Not clamped to the clip. */
export function clipSrc<Out extends SeqT | CompT>(a: { offset: RefT; speed?: number }, start: Out, out: NoInfer<Out>): SrcUnder<Out> {
  return (a.offset + (out - start) * (a.speed || 1)) as SrcUnder<Out>;
}

/** How much later than on its own clock a source instant plays: where it plays, less its own time. */
export const clockShift = <Out extends SeqT | CompT>(out: Out, src: SrcUnder<NoInfer<Out>>): number => (out as number) - src;

/** Whether every piece plays at its own source time, speed 1: the one layout where a time on either clock
 *  is the same number on the other, give or take `eps`. */
export const playsInPlace = <Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], eps: number): boolean =>
  segs.every((s) => s.speed === 1 && Math.abs((s.outStart as number) - s.srcStart) <= eps);

/** Whether a clip plays faster or slower than it was recorded, its speed read as the app stores it
 *  (none is 1), give or take rounding. */
export function isSpedSegment(a: { speed?: number } | undefined): boolean {
  return Math.abs((a?.speed || 1) - 1) > 1e-6;
}

/** A recording laid whole from 0, its two clocks equal. Only for a track with no scene of its own and for
 *  a clip that cites a recording directly; a track that has clips has its own clock (`trackSegs`). */
export const identitySeg = (refId: string, seconds: number): TrackSeg =>
  ({ outStart: 0 as SeqT, refId, srcStart: 0 as TrackT, srcEnd: seconds as TrackT, speed: 1 });

/** The fields that decide whether a clip is an active audio tau, so the text layer's own clip
 *  type and raw document JSON can ask as well as a `Tau`. */
interface TauFlags {
  audioSegment?: { mediaRefId?: string };
  isBlocked?: boolean;
  isScriptClip?: boolean;
}

/** A clip known to be an active audio tau (`isActiveAudioTau`): its audio and the recording it
 *  cites are both there. */
export type ActiveAudioTau<T extends TauFlags = Tau> = T & {
  audioSegment: NonNullable<T["audioSegment"]> & { mediaRefId: string };
};

/**
 * Whether a clip's text is the words of a recording: it cites one and is not a script clip. A
 * clip struck through (`isBlocked`) counts. It plays nothing, but it keeps its text and can be
 * un-struck, and the app checks and re-renders its text like any other clip's
 * (docs/document-format.md), so whatever writes clip text writes it too.
 */
export function holdsRecordedText<T extends TauFlags>(tau: T): tau is ActiveAudioTau<T> {
  return !!tau.audioSegment?.mediaRefId && !tau.isScriptClip;
}

/**
 * Whether a clip contributes audio and words to its timeline. It must cite a recording (a
 * silence spacer has an audio segment with no `mediaRefId`), not be blocked (the app's
 * "Ignore": the audio is there but skipped), and not be a script clip (text with no recording).
 * The words under a track's active audio taus are its active words (`resolvedAlignmentForTrack`).
 *
 * Two questions it does not answer: whether the clip is loud enough to hear (one with `gain: 0`
 * is still active), and whether it advances the clock (`resolveAll` advances through every tau).
 */
export function isActiveAudioTau<T extends TauFlags>(tau: T): tau is ActiveAudioTau<T> {
  return !!tau.audioSegment?.mediaRefId && !tau.isBlocked && !tau.isScriptClip;
}

/**
 * Whether one clip holds all of `[s0, s1]`, a span on the REF clock its offset is on, give or
 * take `eps` seconds at each end. Takes the audio segment; a spacer (no `mediaRefId`) holds
 * nothing. Seconds are all it compares: a caller whose clips play from more than one recording
 * checks the ref itself. A muted or blocked clip still holds its span.
 */
export function holdsSpan(
  a: { mediaRefId?: string; offset?: RefT; duration?: number } | undefined,
  s0: RefT,
  s1: RefT,
  eps: number,
): a is { mediaRefId: string; offset: RefT; duration: number } {
  return !!a?.mediaRefId && a.offset != null && a.duration != null && a.offset <= s0 + eps && a.offset + a.duration >= s1 - eps;
}

/**
 * A slot in the full per-tau timeline partition: either an audio play-instruction
 * or a gap (spacer / blocked / script-clip) that occupies output time but plays no
 * source. Both carry the originating `tau` so viewers can recover identity (id,
 * text, gain) — the query ops (`clip`/`toSource`/`toOutput`) stay on bare `Seg`.
 */
export type Slot<Out extends number = number, Src extends number = number> =
  | { kind: "audio"; seg: Seg<Out, Src>; tau: Tau }
  | { kind: "gap"; outStart: Out; outEnd: Out; tau: Tau };

/**
 * How long a clip takes to play: `duration / speed`, in seconds on its container's OUTPUT
 * clock. `duration` alone is SOURCE seconds — a clip sped to 2x plays in half of them. Takes
 * the audio segment, not the tau, so a `TauSpec` an edit is about to write measures the same
 * way as a stored clip. No segment (a text-only tau) or no duration = 0; no speed = 1.
 */
export function renderedDuration(a: { duration?: number; speed?: number } | undefined): number {
  return (a?.duration ?? 0) / (a?.speed || 1);
}

/**
 * Translate a whole container into the FULL per-tau timeline — audio slots AND
 * gaps, in order, each tagged with its tau. This is the partition a viewer wants
 * (it needs to draw silence bands and label clips); the query surface wants
 * `resolve` (audio only). `resolve` is derived from this, so the coordinate math
 * lives in exactly one place.
 *
 * An active audio tau (`isActiveAudioTau`) is an audio slot; everything else that
 * occupies time is a gap (so a blocked/struck tau is a gap, not kept audio).
 */
export function resolveAll(taus: Tau[]): Slot[] {
  const out: Slot[] = [];
  let pos = 0;
  for (const tau of taus) {
    const as = tau.audioSegment;
    const speed = as?.speed || 1;
    const rendered = renderedDuration(as);
    const outStart = pos;
    if (isActiveAudioTau(tau)) {
      const { mediaRefId, offset, duration } = tau.audioSegment;
      out.push({
        kind: "audio",
        seg: { outStart, refId: mediaRefId, srcStart: offset, srcEnd: offset + duration, speed },
        tau,
      });
    } else if (rendered > 0) {
      out.push({ kind: "gap", outStart, outEnd: outStart + rendered, tau });
    }
    pos += rendered;
  }
  return out;
}

/**
 * Per-tau start on the OUTPUT clock, aligned 1:1 to `taus` — the cumulative
 * rendered position BEFORE each tau. Advances through EVERY tau (spacers /
 * silence / blocked included; rendered = `duration / speed`), so a marker derived
 * from `starts[i]` accounts for silence and speed. `starts[i]` is tau i's
 * `outStart`; `starts[i] + duration/speed` is its `outEnd`.
 *
 * The per-tau comp/sequence clock the lint rules + seam analysis need — same
 * arithmetic as `resolveAll`, kept index-aligned for callers that walk the raw
 * tau list with prev/next. (Skipping a silence tau's advance under-counts comp
 * time; dropping `/speed` mis-places markers in a sped clip — both are why the
 * hand-rolled `compT += duration` accumulators were wrong.)
 */
function clipStarts(taus: Tau[]): number[] {
  const starts: number[] = [];
  let pos = 0;
  for (const tau of taus) {
    starts.push(pos);
    pos += renderedDuration(tau.audioSegment);
  }
  return starts;
}

/**
 * Translate a whole container into the play-instruction timeline (audio only).
 *
 * One `Seg` per audio tau; spacers / blocked / script-clip taus emit no `Seg` but
 * still advance the output clock (their rendered duration is a gap). Derived from
 * `resolveAll` — same arithmetic, just the audio slots. (Was `buildTauPositionMap`.)
 */
export function resolve(taus: Tau[]): Seg[] {
  const segs: Seg[] = [];
  for (const slot of resolveAll(taus)) {
    if (slot.kind === "audio") segs.push(slot.seg);
  }
  return segs;
}

// The walk above does not know what holds the clips; the caller does, and says so by which of these
// it calls. That is where a stored clip list first gets its clocks.

/** A clip as a track's, where the caller has been told the timeline it is on is a track's. */
export const asTrackTau = (tau: Tau): TrackTau => tau as TrackTau;

/** A clip list not known to be a track scene's: one that is has `trackSlots`, `trackSegs`, `trackTauStarts`. */
type NotTrack<C extends RefT> = [C] extends [TrackT] ? never : Tau<C>[];

/** A track scene's clips: `resolveAll`, on sequence time ← track time. */
export const trackSlots = (taus: TrackTau[]): Slot<SeqT, TrackT>[] => resolveAll(taus) as Slot<SeqT, TrackT>[];
/** A track scene's playing pieces: `resolve`, on sequence time ← track time. */
export const trackSegs = (taus: TrackTau[]): TrackSeg[] => resolve(taus) as TrackSeg[];
/** Where each clip of a track scene starts, on the sequence. */
export const trackTauStarts = (taus: TrackTau[]): SeqT[] => clipStarts(taus) as SeqT[];
/** A composition's clips: `resolveAll`, on composition time ← each clip's own clock. */
export const compSlots = <C extends RefT>(taus: NotTrack<C>): Slot<CompT, RefT>[] => resolveAll(taus) as Slot<CompT, RefT>[];
/** A composition's playing pieces: `resolve`, on composition time ← each clip's own clock. */
export const compSegs = <C extends RefT>(taus: NotTrack<C>): CompSeg[] => resolve(taus) as CompSeg[];
/** Where each clip of a composition starts, on its timeline. */
export const tauCompStarts = <C extends RefT>(taus: NotTrack<C>): CompT[] => clipStarts(taus) as CompT[];

/**
 * Take an output-time range `[a, b)` of the timeline — a pure slice of the
 * instruction list, re-based so the result starts at output 0. A range spanning a
 * spacer/cut yields multiple segs with the gap preserved (their `outStart`s leave
 * a hole). Overlap-based, no EPS (matches `seqWindowSlices`).
 */
export function clip<Out extends number, Src extends number>(segs: Seg<Out, Src>[], a: NoInfer<Out>, b: NoInfer<Out>): Seg<number, Src>[] {
  const out: Seg<number, Src>[] = [];
  for (const s of segs) {
    const lo = Math.max(a, s.outStart) as Out;
    const hi = Math.min(b, outEnd(s)) as Out;
    if (hi <= lo) continue;
    out.push({
      outStart: lo - a,
      refId: s.refId,
      srcStart: srcOf(s, lo),
      srcEnd: srcOf(s, hi),
      speed: s.speed,
    });
  }
  return out;
}

/** The piece playing at an output time, by the rule `toSource` states; undefined inside a spacer/cut. */
export function segAt<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], t: NoInfer<Out>): Seg<Out, Src> | undefined {
  return segs.find((s) => t >= s.outStart - EPS && t < outEnd(s)) ?? segs.find((s) => Math.abs(t - s.outStart) < EPS);
}

/**
 * Point, down: an output time → where it plays from, or `null` inside a spacer/cut.
 * Half-open `[outStart, outEnd)` with an EPS start-fallback so a point exactly on a
 * boundary belongs to the seg starting there (mirrors `seqTimeToSourceTime` — note
 * NO EPS on the high end, which once landed playback ~0.9s early).
 */
export function toSource<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], t: NoInfer<Out>): { refId: string; t: Src } | null {
  const s = segAt(segs, t);
  return s ? { refId: s.refId, t: srcOf(s, t) } : null;
}

/**
 * Point, up: a source time in `refId` → the output time(s) it appears at. A clip
 * reused N times in the edit returns N values — the up direction is one-to-many.
 * Empty if that source instant was cut. Half-open `[srcStart, srcEnd)` with EPS
 * (mirrors `remapToSequenceTime`'s per-word match).
 */
export function toOutput<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], refId: string, srcT: NoInfer<Src>): Out[] {
  const res: Out[] = [];
  for (const s of segs) {
    if (s.refId !== refId) continue;
    if (srcT >= s.srcStart - EPS && srcT < s.srcEnd - EPS) {
      res.push(outOf(s, srcT));
    }
  }
  return res;
}

/**
 * Sequence-offset → composition-time mapper for ONE composition's taus. The comp taus cite
 * the combined-sequence ref, so a "sequence time" here is that ref's `audioSegment.offset`;
 * this resolves it to comp time by finding the covering tau and adding the index-aligned
 * `tauCompStarts` base (precomputed once). Three closures share that base:
 *  - `toComp`   — exact; `null` when the point lies in cut material (no comp tau covers it).
 *  - `toCompClamped` — falls back to the nearest kept-tau EDGE (flagged `outside: true`) so a
 *    point inside a cut still resolves to the closest comp position (the edge is where the
 *    listener wants to land anyway).
 *  - `stretchToComp` — where the part of a stretch that plays starts and ends, by sequence order
 *    (`end` is before `start` in a composition that plays it out of order); `null` when none does.
 * `seqRefId` gates which taus count (the combined-sequence ref); `undefined` → nothing maps.
 * The single home for the two inline copies that lived in cli/fst-serve.ts (/lint, /history).
 */
export function seqToCompMapper(
  taus: Tau[],
  seqRefId: string | undefined,
): {
  toComp: (seqT: SeqT) => CompT | null;
  toCompClamped: (seqT: SeqT) => { compTime: CompT; outside: boolean } | null;
  stretchToComp: (s0: SeqT, s1: SeqT) => { start: CompT; end: CompT } | null;
} {
  const starts = tauCompStarts(taus);
  const toComp = (t: SeqT): CompT | null => {
    for (let i = 0; i < taus.length; i++) {
      const a = taus[i].audioSegment;
      if (!a?.mediaRefId || a.mediaRefId !== seqRefId || a.offset == null || a.duration == null) continue;
      if (t >= a.offset && t < a.offset + a.duration) return clipOut(a, starts[i], t);
    }
    return null;
  };
  const toCompClamped = (seqT: SeqT): { compTime: CompT; outside: boolean } | null => {
    const exact = toComp(seqT);
    if (exact != null) return { compTime: exact, outside: false };
    let best: { compTime: CompT; dist: number } | null = null;
    for (let i = 0; i < taus.length; i++) {
      const a = taus[i].audioSegment;
      if (!a?.mediaRefId || a.mediaRefId !== seqRefId || a.offset == null || a.duration == null) continue;
      const lo = a.offset, hi = plus(a.offset, a.duration);
      const edgeSeq = seqT < lo ? lo : hi;
      const dist = Math.abs(seqT - edgeSeq);
      if (!best || dist < best.dist) best = { compTime: clipOut(a, starts[i], edgeSeq), dist };
    }
    return best ? { compTime: best.compTime, outside: true } : null;
  };
  const stretchToComp = (s0: SeqT, s1: SeqT): { start: CompT; end: CompT } | null => {
    let first: { seq: RefT; comp: CompT } | null = null;
    let last: { seq: RefT; comp: CompT } | null = null;
    for (let i = 0; i < taus.length; i++) {
      const a = taus[i].audioSegment;
      if (!a?.mediaRefId || a.mediaRefId !== seqRefId || a.offset == null || a.duration == null) continue;
      const lo = later<RefT>(a.offset, s0), hi = earlier<RefT>(plus(a.offset, a.duration), s1);
      if (hi <= lo) continue;
      if (!first || lo < first.seq) first = { seq: lo, comp: clipOut(a, starts[i], lo) };
      if (!last || hi > last.seq) last = { seq: hi, comp: clipOut(a, starts[i], hi) };
    }
    return first && last ? { start: first.comp, end: last.comp } : null;
  };
  return { toComp, toCompClamped, stretchToComp };
}
