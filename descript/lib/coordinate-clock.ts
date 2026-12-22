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

import type { Tau } from "./types.js";
import { asComp, type CompT, type SeqT } from "./clock-types.js";

const EPS = 0.001;

/**
 * One play-instruction. Output `[outStart, outEnd(s))` plays `refId` over
 * `[srcStart, srcEnd)` of its recording, at `speed` (>1 = faster, shorter output).
 * Output length is `(srcEnd - srcStart) / speed`, NOT `srcEnd - srcStart`.
 */
export interface Seg {
  outStart: number;
  refId: string;
  srcStart: number;
  srcEnd: number;
  speed: number;
}

/** End of a seg on the OUTPUT clock. */
export function outEnd(s: Seg): number {
  return s.outStart + (s.srcEnd - s.srcStart) / s.speed;
}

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
  a: { mediaRefId?: string; offset?: number; duration?: number } | undefined,
  s0: number,
  s1: number,
  eps: number,
): a is { mediaRefId: string; offset: number; duration: number } {
  return !!a?.mediaRefId && a.offset != null && a.duration != null && a.offset <= s0 + eps && a.offset + a.duration >= s1 - eps;
}

/**
 * A slot in the full per-tau timeline partition: either an audio play-instruction
 * or a gap (spacer / blocked / script-clip) that occupies output time but plays no
 * source. Both carry the originating `tau` so viewers can recover identity (id,
 * text, gain) — the query ops (`clip`/`toSource`/`toOutput`) stay on bare `Seg`.
 */
export type Slot = { kind: "audio"; seg: Seg; tau: Tau } | { kind: "gap"; outStart: number; outEnd: number; tau: Tau };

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
export function tauCompStarts(taus: Tau[]): number[] {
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

/**
 * Take an output-time range `[a, b)` of the timeline — a pure slice of the
 * instruction list, re-based so the result starts at output 0. A range spanning a
 * spacer/cut yields multiple segs with the gap preserved (their `outStart`s leave
 * a hole). Overlap-based, no EPS (matches `seqWindowSlices`).
 */
export function clip(segs: Seg[], a: number, b: number): Seg[] {
  const out: Seg[] = [];
  for (const s of segs) {
    const lo = Math.max(a, s.outStart);
    const hi = Math.min(b, outEnd(s));
    if (hi <= lo) continue;
    out.push({
      outStart: lo - a,
      refId: s.refId,
      srcStart: s.srcStart + (lo - s.outStart) * s.speed,
      srcEnd: s.srcStart + (hi - s.outStart) * s.speed,
      speed: s.speed,
    });
  }
  return out;
}

/**
 * Point, down: an output time → where it plays from, or `null` inside a spacer/cut.
 * Half-open `[outStart, outEnd)` with an EPS start-fallback so a point exactly on a
 * boundary belongs to the seg starting there (mirrors `seqTimeToSourceTime` — note
 * NO EPS on the high end, which once landed playback ~0.9s early).
 */
export function toSource(segs: Seg[], t: number): { refId: string; t: number } | null {
  const s =
    segs.find((s) => t >= s.outStart - EPS && t < outEnd(s)) ?? segs.find((s) => Math.abs(t - s.outStart) < EPS);
  if (!s) return null;
  return { refId: s.refId, t: s.srcStart + (t - s.outStart) * s.speed };
}

/**
 * Point, up: a source time in `refId` → the output time(s) it appears at. A clip
 * reused N times in the edit returns N values — the up direction is one-to-many.
 * Empty if that source instant was cut. Half-open `[srcStart, srcEnd)` with EPS
 * (mirrors `remapToSequenceTime`'s per-word match).
 */
export function toOutput(segs: Seg[], refId: string, srcT: number): number[] {
  const res: number[] = [];
  for (const s of segs) {
    if (s.refId !== refId) continue;
    if (srcT >= s.srcStart - EPS && srcT < s.srcEnd - EPS) {
      res.push(s.outStart + (srcT - s.srcStart) / s.speed);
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
      if (t >= a.offset && t < a.offset + a.duration) return asComp(starts[i] + (t - a.offset) / (a.speed || 1));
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
      const lo = a.offset, hi = a.offset + a.duration, speed = a.speed || 1;
      const edgeSeq = seqT < lo ? lo : hi;
      const edgeComp = starts[i] + (edgeSeq - lo) / speed;
      const dist = Math.abs(seqT - edgeSeq);
      if (!best || dist < best.dist) best = { compTime: asComp(edgeComp), dist };
    }
    return best ? { compTime: best.compTime, outside: true } : null;
  };
  const stretchToComp = (s0: SeqT, s1: SeqT): { start: CompT; end: CompT } | null => {
    let first: { seq: number; comp: number } | null = null;
    let last: { seq: number; comp: number } | null = null;
    for (let i = 0; i < taus.length; i++) {
      const a = taus[i].audioSegment;
      if (!a?.mediaRefId || a.mediaRefId !== seqRefId || a.offset == null || a.duration == null) continue;
      const lo = Math.max(a.offset, s0), hi = Math.min(a.offset + a.duration, s1);
      if (hi <= lo) continue;
      const comp = (t: number) => starts[i] + (t - a.offset) / (a.speed || 1);
      if (!first || lo < first.seq) first = { seq: lo, comp: comp(lo) };
      if (!last || hi > last.seq) last = { seq: hi, comp: comp(hi) };
    }
    return first && last ? { start: asComp(first.comp), end: asComp(last.comp) } : null;
  };
  return { toComp, toCompClamped, stretchToComp };
}
