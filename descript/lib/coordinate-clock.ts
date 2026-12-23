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

import type { Tau, AudioTau, TrackTau } from "./types.js";
import { earlier, later, playedLen, plus, type CompT, type PlayDur, type RecDur, type RefT, type SeqT, type TrackT } from "./clock-types.js";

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

/** All a map between the two clocks needs: a point of each that go together, and the speed between. */
type Affine<Out extends number, Src extends number> = Pick<Seg<Out, Src>, "outStart" | "srcStart" | "speed">;

/** End of a seg on the OUTPUT clock. */
export function outEnd<Out extends number>(s: Omit<Seg<Out>, "refId">): Out {
  return outOf(s, s.srcEnd);
}
/** An instant of the piece's source, on its OUTPUT clock. Not clamped to the piece. */
export function outOf<Out extends number, Src extends number>(s: Affine<Out, Src>, src: NoInfer<Src>): Out {
  return (s.outStart + (src - s.srcStart) / s.speed) as Out;
}
/** An instant of the piece's output, on its SOURCE clock. Not clamped to the piece. */
export function srcOf<Out extends number, Src extends number>(s: Affine<Out, Src>, out: NoInfer<Out>): Src {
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
  return outOf<Out, RefT>({ outStart: start, srcStart: a.offset, speed: a.speed || 1 }, t);
}

/** The way back: which instant of its media a clip plays at `out`. Not clamped to the clip. */
export function clipSrc<Out extends SeqT | CompT>(a: { offset: RefT; speed?: number }, start: Out, out: NoInfer<Out>): SrcUnder<Out> {
  return srcOf<Out, RefT>({ outStart: start, srcStart: a.offset, speed: a.speed || 1 }, out) as SrcUnder<Out>;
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
export type ActiveAudioTau<T extends TauFlags = Tau> = AudioTau<T>;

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
 * is still active), and whether it advances the clock (`layout`: a spacer does, a composition's struck clip
 * does not).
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
 * What a clip's place on a timeline does there: plays a piece of a recording (`audio`), holds time
 * and plays nothing (`gap`: a spacer, a script clip), or holds no time at all (`struck`: the point
 * `at` is where it would come back if it were un-struck). Each carries its `tau`, so a viewer can
 * say which clip it is; the queries (`clip`/`toSource`/`toOutput`) take the bare `Seg`.
 */
export type Slot<Out extends number = number, Src extends number = number> = HeldSlot<Out, Src> | StruckSlot<Out>;
/** A slot that holds time. A track's clips have no other kind (`STRUCK_ON`). */
export type HeldSlot<Out extends number = number, Src extends number = number> =
  | { kind: "audio"; seg: Seg<Out, Src>; tau: Tau }
  | { kind: "gap"; outStart: Out; outEnd: Out; tau: Tau };
export interface StruckSlot<Out extends number = number> {
  kind: "struck";
  at: Out;
  tau: Tau;
}

/**
 * What a struck clip does to the time after it, by what holds the clip.
 *
 * On a composition it takes none: what follows starts where the struck clip would have. Seen in the
 * app 2026-09-27 (lib/patch-word-edits.ts: an export came out shorter by exactly the struck
 * clip's length), and the app's own clip clock says the same (`AppClip.rendered`, lib/app-clips.ts).
 *
 * On a track NOBODY HAS LOOKED. The app strikes clips of a composition; no document we have holds a
 * struck track clip. This keeps the arithmetic we had, and the lint reports such a clip
 * (track-clip-unproven) so that the day one turns up it is seen. The app's roll-up gives it no time
 * (`rollupInputs`, lib/resolve-formatted-words.ts), so "skipped" is the likely answer.
 */
const STRUCK_ON = { composition: "skipped", track: "holds its time" } as const;
type Container = keyof typeof STRUCK_ON;

/**
 * How long a clip takes to play: `duration / speed`, in seconds on its container's OUTPUT
 * clock. `duration` alone is SOURCE seconds — a clip sped to 2x plays in half of them. Takes
 * the audio segment, not the tau, so a `TauSpec` an edit is about to write measures the same
 * way as a stored clip. No segment (a text-only tau) or no duration = 0; no speed = 1.
 */
export function renderedDuration(a: { duration?: RecDur; speed?: number } | undefined): PlayDur {
  return playedLen(a?.duration ?? 0, a?.speed);
}

/**
 * How long a composition's clip holds its timeline: `renderedDuration`, and nothing when it is
 * struck. Whatever adds up a composition's clips adds this. (`renderedDuration` is how long the clip
 * would play; a report on a struck clip wants that one.)
 */
export const playsFor = (tau: { audioSegment?: { duration?: RecDur; speed?: number }; isBlocked?: boolean }): PlayDur =>
  tau.isBlocked ? 0 : renderedDuration(tau.audioSegment);

/**
 * THE LAYOUT: a container's clips in order, each where it stands on the container's own clock. Every
 * clip advances it by the time it holds (spacers and speed counted; a struck clip by `STRUCK_ON`),
 * and everything else here is read off this one walk.
 */
function layout<Out extends number, T extends Tau>(taus: readonly T[], on: Container): PlacedClip<Out, T>[] {
  let pos = 0;
  return taus.map((tau) => {
    const start = pos;
    pos += takesNoTime(tau, on) ? 0 : renderedDuration(tau.audioSegment);
    return { tau, start: start as Out, end: pos as Out };
  });
}

/** One clip where it stands: from `start` to `end`, the same instant when it holds no time. */
export interface PlacedClip<Out extends number, T = Tau> {
  tau: T;
  start: Out;
  end: Out;
}

const takesNoTime = (tau: Tau, on: Container): boolean => !!tau.isBlocked && STRUCK_ON[on] === "skipped";

/** The layout as slots. A clip that holds no time and is not struck (text with no media) has none. */
function slots(taus: readonly Tau[], on: Container): Slot[] {
  return layout(taus, on).flatMap(({ tau, start, end }): Slot[] => {
    if (takesNoTime(tau, on)) return [{ kind: "struck", at: start, tau }];
    if (isActiveAudioTau(tau)) {
      const { mediaRefId, offset, duration, speed } = tau.audioSegment;
      return [{ kind: "audio", seg: { outStart: start, refId: mediaRefId, srcStart: offset, srcEnd: offset + duration, speed: speed || 1 }, tau }];
    }
    return end > start ? [{ kind: "gap", outStart: start, outEnd: end, tau }] : [];
  });
}

const playing = <Out extends number, Src extends number>(all: readonly Slot<Out, Src>[]): Seg<Out, Src>[] => all.flatMap((s) => (s.kind === "audio" ? [s.seg] : []));

// The walk above does not know what holds the clips; the caller does, and says so by which of these
// it calls. That is where a stored clip list first gets its clocks.

/** A clip as a track's, where the caller has been told the timeline it is on is a track's. */
export const asTrackTau = (tau: Tau): TrackTau => tau as TrackTau;

/** A clip list not known to be a track scene's: one that is has `trackSlots`, `trackSegs`, `trackTauStarts`. */
type NotTrack<C extends RefT> = [C] extends [TrackT] ? never : Tau<C>[];

/** A track scene's clips, on sequence time ← track time. */
export const trackSlots = (taus: TrackTau[]): HeldSlot<SeqT, TrackT>[] => slots(taus, "track") as HeldSlot<SeqT, TrackT>[];
/** A track scene's playing pieces, one per audio clip. */
export const trackSegs = (taus: TrackTau[]): TrackSeg[] => playing(slots(taus, "track")) as TrackSeg[];
/** Every clip of a track scene where it stands on the sequence. */
export const trackPlaces = (taus: readonly TrackTau[]): PlacedClip<SeqT, TrackTau>[] => layout(taus, "track");
/** Every clip of a composition where it stands on its timeline. */
export const compPlaces = <T extends Tau>(taus: readonly T[]): PlacedClip<CompT, T>[] => layout(taus, "composition");
/** How long a composition plays. */
export const compLength = (taus: readonly Tau[]): PlayDur => compPlaces(taus).at(-1)?.end ?? 0;
/** Where each clip of a track scene starts, on the sequence: one per clip. */
export const trackTauStarts = (taus: TrackTau[]): SeqT[] => trackPlaces(taus).map((c) => c.start);
/** A composition's clips, on composition time ← each clip's own clock. */
export const compSlots = <C extends RefT>(taus: NotTrack<C>): Slot<CompT, RefT>[] => slots(taus, "composition") as Slot<CompT, RefT>[];
/** A composition's playing pieces, one per audio clip. */
export const compSegs = <C extends RefT>(taus: NotTrack<C>): CompSeg[] => playing(slots(taus, "composition")) as CompSeg[];
/** Where each clip of a composition starts, on its timeline: one per clip. A struck clip starts where the next does. */
export const tauCompStarts = <C extends RefT>(taus: NotTrack<C>): CompT[] => compPlaces<Tau>(taus).map((c) => c.start);

/** s — two instants this close are one instant: float noise from adding up a long timeline, and nothing
 *  else. What a listener could not tell apart, and how far a stored edge may be off and still be the
 *  same edge, are other questions, asked by name where they matter. */
export const SAME = 1e-6;

/** s — how far a word's stored time, or a time computed from one, may be off the edge of the clip that
 *  was cut at it, and still be that edge. */
export const AT_EDGE = 0.001;

/**
 * Whether `t` is in `[from, to)`. HALF-OPEN: an instant on a cut belongs to what starts there, so of
 * two spans that meet exactly one holds it. `early` is how long before `from` already counts as there,
 * and so how long before `to` belongs to the next one.
 */
export const holds = <T extends number>(from: T, to: NoInfer<T>, t: NoInfer<T>, early = SAME): boolean => t >= from - early && t < to - early;

/**
 * RESTRICT, then slide to 0: what plays in `[a, b)` of the output, as pieces of a timeline that
 * starts at `a`. A silence, or a cut, is a hole between them.
 */
export function clip<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], a: NoInfer<Out>, b: NoInfer<Out>): Seg<number, Src>[] {
  return segs.flatMap((s) => {
    const lo = Math.max(a, s.outStart) as Out, hi = Math.min(b, outEnd(s)) as Out;
    return hi - lo <= SAME ? [] : [{ ...s, outStart: lo - a, srcStart: srcOf(s, lo), srcEnd: srcOf(s, hi) }];
  });
}

/**
 * COMPOSE two maps: `outer` plays spans of the clock `inner` lays out, so the result plays `inner`'s
 * media straight on `outer`'s output. What `inner` plays nothing at is a hole; speeds multiply.
 */
export function compose<Out extends number, Mid extends number, Src extends number>(outer: readonly Omit<Seg<Out, Mid>, "refId">[], inner: readonly Seg<Mid, Src>[]): Seg<Out, Src>[] {
  return outer.flatMap((o) =>
    clip(inner, o.srcStart as NoInfer<Mid>, o.srcEnd as NoInfer<Mid>).map((p) => ({ ...p, outStart: (o.outStart + p.outStart / o.speed) as Out, speed: o.speed * p.speed })),
  );
}

/**
 * AT: the piece playing at an output time; undefined inside a spacer or a cut. Not `holds(…, AT_EDGE)`:
 * a time just before an edge is given to the piece that ends there, and to the one that starts there
 * only when nothing else plays. Giving it to the next one landed playback in the wrong clip, 0.9 s off.
 */
export function segAt<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], t: NoInfer<Out>): Seg<Out, Src> | undefined {
  return segs.find((s) => t >= s.outStart - AT_EDGE && t < outEnd(s)) ?? segs.find((s) => Math.abs(t - s.outStart) < AT_EDGE);
}

/** AT, as the instant of the recording heard there, or `null` inside a spacer/cut. */
export function toSource<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], t: NoInfer<Out>): { refId: string; t: Src } | null {
  const s = segAt(segs, t);
  return s ? { refId: s.refId, t: srcOf(s, t) } : null;
}

/** Whether a piece plays an instant of its recording. The instants asked about are words' starts, and a
 *  clip is cut at one: a start a hair before the edge is the next clip's word. */
export const playsInstant = <Src extends number>(s: Seg<number, Src>, srcT: NoInfer<Src>): boolean => holds(s.srcStart, s.srcEnd, srcT, AT_EDGE);

/** PREIMAGE: every output time an instant of recording `refId` is heard at. None if it was cut; more than
 *  one if the clip is used again. */
export function toOutput<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], refId: string, srcT: NoInfer<Src>): Out[] {
  return segs.flatMap((s) => (s.refId === refId && playsInstant(s, srcT) ? [outOf(s, srcT)] : []));
}

/** A stretch of an output clock. */
export interface Stretch<Out extends number> {
  start: Out;
  end: Out;
}

/** Stretches in time order, those that meet or overlap made one. */
export function joined<Out extends number>(all: readonly Stretch<Out>[]): Stretch<Out>[] {
  const out: Stretch<Out>[] = [];
  for (const s of [...all].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && s.start <= last.end + SAME) last.end = Math.max(last.end, s.end) as Out;
    else out.push({ ...s });
  }
  return out;
}

/** PREIMAGE of a span: every stretch of the output that plays some of `[a, b)` of the recording. None if
 *  all of it was cut, several if something now stands inside it or it is played again. An instant
 *  (`a` = `b`) gives the instants it is heard at. */
export function toOutputSpans<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], a: NoInfer<Src>, b: NoInfer<Src>): Stretch<Out>[] {
  return joined(segs.flatMap((s) => {
    if (b - a <= SAME) return playsInstant(s, a) ? [{ start: outOf(s, a), end: outOf(s, a) }] : [];
    const lo = Math.max(a, s.srcStart) as Src, hi = Math.min(b, s.srcEnd) as Src;
    return hi - lo > SAME ? [{ start: outOf(s, lo), end: outOf(s, hi) }] : [];
  }));
}

/** NEAREST: the edge of what plays that is least far, in the recording, from `[a, b]`, which itself plays
 *  nowhere; `off` is how far. Null when nothing plays. */
export function nearestPlayed<Out extends number, Src extends number>(segs: readonly Seg<Out, Src>[], a: NoInfer<Src>, b: NoInfer<Src>): { at: Out; off: number } | null {
  let best: { at: Out; off: number } | null = null;
  for (const s of segs) {
    const off = Math.max(a - s.srcEnd, s.srcStart - b, 0);
    if (!best || off < best.off) best = { at: a >= s.srcEnd ? outEnd(s) : outOf(s, Math.max(a, s.srcStart) as Src), off };
  }
  return best;
}

/**
 * A sequence's clock onto one composition's, for a composition that cites the sequence `seqRefId`
 * (`undefined`: nothing maps).
 *  - `toComp`: where a sequence instant first plays; `null` when the composition does not play it.
 *  - `toCompClamped`: NEAREST. The same, and for an instant that does not play the nearest edge of what
 *    does, flagged `outside: true`: the edge is where the listener wants to land anyway. A struck clip
 *    is an edge too, the one point its audio was struck from.
 *  - `stretchToComp`: IMAGE. Where the part of a stretch that plays starts and ends, by sequence order
 *    (`end` is before `start` in a composition that plays it out of order); `null` when none does.
 */
export function seqToCompMapper(
  taus: Tau[],
  seqRefId: string | undefined,
): {
  toComp: (seqT: SeqT) => CompT | null;
  toCompClamped: (seqT: SeqT) => { compTime: CompT; outside: boolean } | null;
  stretchToComp: (s0: SeqT, s1: SeqT) => { start: CompT; end: CompT } | null;
} {
  const all = compSlots(taus).filter((s) => s.tau.audioSegment?.mediaRefId !== undefined && s.tau.audioSegment.mediaRefId === seqRefId);
  const segs = playing(all);
  /** a stretch of the sequence, and where its two ends are on the composition */
  const spans = all.flatMap((s) => {
    if (s.kind === "audio") return [{ lo: s.seg.srcStart, hi: s.seg.srcEnd, start: s.seg.outStart, end: outEnd(s.seg) }];
    const a = s.tau.audioSegment;
    return s.kind === "struck" && a?.offset != null ? [{ lo: a.offset, hi: plus(a.offset, a.duration ?? 0), start: s.at, end: s.at }] : [];
  });
  const toComp = (t: SeqT): CompT | null => {
    const s = segs.find((x) => holds(x.srcStart, x.srcEnd, t));
    return s ? outOf(s, t) : null;
  };
  const toCompClamped = (t: SeqT): { compTime: CompT; outside: boolean } | null => {
    const exact = toComp(t);
    if (exact != null) return { compTime: exact, outside: false };
    const off = (s: { lo: RefT; hi: RefT }) => Math.max(s.lo - t, t - s.hi, 0);
    const best = spans.reduce<(typeof spans)[number] | null>((b, s) => (b && off(b) <= off(s) ? b : s), null);
    return best && { compTime: t < best.lo ? best.start : best.end, outside: true };
  };
  const stretchToComp = (s0: SeqT, s1: SeqT): { start: CompT; end: CompT } | null => {
    let first: { at: RefT; seg: CompSeg } | null = null;
    let last: { at: RefT; seg: CompSeg } | null = null;
    for (const seg of segs) {
      const lo = later<RefT>(seg.srcStart, s0), hi = earlier<RefT>(seg.srcEnd, s1);
      if (hi <= lo) continue;
      if (!first || lo < first.at) first = { at: lo, seg };
      if (!last || hi > last.at) last = { at: hi, seg };
    }
    return first && last ? { start: outOf(first.seg, first.at), end: outOf(last.seg, last.at) } : null;
  };
  return { toComp, toCompClamped, stretchToComp };
}
