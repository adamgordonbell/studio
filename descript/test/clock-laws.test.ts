/**
 * clock-laws.test.ts — what is true of every timeline (lib/coordinate-clock.ts, lib/audio/track-clock.ts).
 *
 * THE FILM is what a clip list means, and all of what it means: frame by frame, which instant of
 * which recording is heard, or null for silence. A clip that plays puts its frames in, a spacer puts
 * nulls in, a struck clip puts nothing in, and the clips' films are laid end to end. It is written
 * here without the code under test. Each operation is then one sentence about the film.
 *
 * The timelines are made up from a fixed seed. Lengths are whole frames and speeds powers of two, so
 * the arithmetic is exact and the laws can say "equal"; one law takes any speed, to the nanosecond.
 */

import { describe, it, expect } from "vitest";
import { clip, clipOut, clipSrc, compLength, compose, compPlaces, compSegs, compSlots, outEnd, nearestPlayed, seqToCompMapper, toOutput, toOutputSpans, toSource, trackSegs, type Seg } from "../lib/coordinate-clock";
import { DIRECT_CLOCK, seqSpanToTrack, seqToTrack, seqWindowToSrc, srcSpanToSeq, trackToSeq } from "../lib/audio/track-clock";
import { asComp, asRef, asSeq, asTrack, playedLen, recordedLen } from "../lib/clock-types";
import { makeTau } from "../lib/doc-helpers";
import type { Tau, TrackTau } from "../lib/types";
import { mulberry32 } from "./seeded-rng";

const FRAME = 1 / 8;
type Frame = { refId: string; t: number } | null;

const rng = mulberry32(20260927);
const int = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)];
const upTo = (n: number): number[] => Array.from({ length: n }, (_, k) => k);

/** A clip that plays `frames` frames, or a silence that long. */
const someClip = (refs: readonly string[], speeds: readonly number[]): Tau => {
  const frames = int(1, 24), speed = pick(speeds), duration = frames * FRAME * speed;
  if (rng() < 0.2) return makeTau({ text: "\n", duration, speed, gain: 0 });
  return makeTau({ text: "x", mediaRefId: pick(refs), offset: asRef(int(0, 80) * FRAME), duration, speed });
};
const struck = (tau: Tau): Tau => ({ ...tau, isBlocked: true });
const nothing = (): Tau => makeTau({ text: "x", duration: 0 });
const someClips = (refs = ["R", "S"], speeds = [0.5, 1, 1, 2]): Tau[] =>
  upTo(int(1, 7)).map(() => {
    const tau = someClip(refs, speeds), r = rng();
    return r < 0.2 ? struck(tau) : r < 0.25 ? nothing() : tau;
  });
/** A track scene: nobody has seen a struck clip on one. */
const someTrack = (ref = "R"): TrackTau[] => upTo(int(1, 7)).map(() => someClip([ref], [0.5, 1, 1, 2]) as TrackTau);

const filmOfClip = ({ audioSegment: a, isBlocked }: Tau): Frame[] => {
  if (!a || isBlocked) return [];
  const speed = a.speed || 1, frames = (a.duration ?? 0) / speed / FRAME;
  return upTo(frames).map((k) => (a.mediaRefId ? { refId: a.mediaRefId, t: (a.offset ?? 0) + k * FRAME * speed } : null));
};
const film = (taus: readonly Tau[]): Frame[] => taus.flatMap(filmOfClip);
/** What a map plays, frame by frame. */
const show = (segs: readonly Seg[], frames: number): Frame[] => upTo(frames).map((k) => toSource(segs, k * FRAME));

/** The law, for many timelines: a failure names the one it broke on. */
const always = (law: string, check: () => void, times = 40): void =>
  it(law, () => {
    for (let i = 0; i < times; i++) check();
  });

describe("a composition's timeline", () => {
  always("AT: every instant plays the frame of the film there, and nothing plays past its end", () => {
    const taus = someClips(), f = film(taus);
    expect(show(compSegs(taus), f.length + 3)).toEqual([...f, null, null, null]);
    expect(compLength(taus)).toBe(f.length * FRAME);
  });

  always("LAYOUT: the clips stand end to end, each for as long as its own film", () => {
    const taus = someClips();
    let at = 0;
    const want = taus.map((tau) => ({ tau, start: at, end: (at += filmOfClip(tau).length * FRAME) }));
    expect(compPlaces(taus)).toEqual(want);
    // and a slot says which of the three a clip is; text with no media is none of them
    expect(compSlots(taus).map((s) => (s.kind === "struck" ? [s.tau, "struck", s.at, s.at] : s.kind === "gap" ? [s.tau, "gap", s.outStart, s.outEnd] : [s.tau, "audio", s.seg.outStart, outEnd(s.seg)]))).toEqual(
      want.filter((p) => p.tau.isBlocked || p.end > p.start).map((p) => [p.tau, p.tau.isBlocked ? "struck" : p.tau.audioSegment?.mediaRefId ? "audio" : "gap", p.start, p.end]),
    );
  });

  always("PREIMAGE: an instant of a recording is heard where the film shows it, every time it does, and nowhere else", () => {
    const taus = someClips(), segs = compSegs(taus);
    film(taus).forEach((fr, k) => fr && expect(toOutput(segs, fr.refId, asRef(fr.t))).toContain(k * FRAME));
    const { refId: any, srcStart, srcEnd } = pick([...segs, { refId: "R", srcStart: asRef(0), srcEnd: asRef(10) }]);
    for (const [refId, t] of [[any, srcStart], [any, srcEnd], ["R", asRef(int(0, 200) * FRAME)]] as const) {
      for (const out of toOutput(segs, refId, t)) expect(toSource(segs, out)).toEqual({ refId, t });
    }
  });

  always("PREIMAGE of a span: heard at an instant when the film shows an instant of it there, and stretches that meet are one", () => {
    const taus = someClips(["R"]), segs = compSegs(taus), f = film(taus), a = int(0, 80), b = a + int(1, 24);
    const on = toOutputSpans(segs, asRef(a * FRAME), asRef(b * FRAME));
    const inside = (t: number) => t >= a * FRAME && t < b * FRAME;
    // a frame holds up to two frames of the recording (speed 2): look at quarters, where every edge can be
    const quarters = upTo(f.length * 4).map((q) => toSource(segs, asComp((q * FRAME) / 4)));
    expect(quarters.map((_, q) => on.some((s) => (q * FRAME) / 4 >= s.start && (q * FRAME) / 4 < s.end))).toEqual(quarters.map((x) => !!x && inside(x.t)));
    on.slice(1).forEach((s, k) => expect(s.start).toBeGreaterThan(on[k].end));
  });

  always("NEAREST, of a span that is not played: the least far edge of what is", () => {
    const taus = someClips(["R"]), segs = compSegs(taus), a = asRef(int(0, 200) * FRAME), b = asRef(a + int(1, 8) * FRAME);
    if (toOutputSpans(segs, a, b).length) return;
    const edges = segs.flatMap((s) => [{ off: a - s.srcEnd, at: outEnd(s) }, { off: s.srcStart - b, at: s.outStart }]).filter((e) => e.off >= 0);
    const off = Math.min(...edges.map((e) => e.off)), got = nearestPlayed(segs, a, b);
    if (!segs.length) return expect(got).toBeNull();
    expect([got?.off, edges.filter((e) => e.off === off).map((e) => e.at)]).toEqual([off, expect.arrayContaining([got?.at])]);
  });

  always("CONCATENATE: one timeline after another is the two maps, the second later by the first's length", () => {
    const a = someClips(), b = someClips(), after = compLength(a);
    expect(compSegs([...a, ...b])).toEqual([...compSegs(a), ...compSegs(b).map((s) => ({ ...s, outStart: s.outStart + after }))]);
  });

  always("A STRUCK CLIP IS NOTHING: with it or without it the timeline is the same", () => {
    const taus = someClips(), at = int(0, taus.length), more = struck(someClip(["R"], [1, 2]));
    expect(compSegs([...taus.slice(0, at), more, ...taus.slice(at)])).toEqual(compSegs(taus.filter((t) => !t.isBlocked)));
  });

  always("RESTRICT: a window's film is that stretch of the film, starting at 0", () => {
    const taus = someClips(), f = film(taus), a = int(0, f.length), b = int(a, f.length);
    expect(show(clip(compSegs(taus), asComp(a * FRAME), asComp(b * FRAME)), b - a)).toEqual(f.slice(a, b));
  });

  always("NEAREST: a sequence instant that plays is where it first plays; one that does not is the nearest edge, and says so", () => {
    const taus = someClips(["SEQ"]);
    // the ends of every clip of the sequence, on both clocks; a struck one's are one point
    const edges = compPlaces(taus).flatMap(({ tau: { audioSegment: a }, start, end }) => (a?.mediaRefId ? [{ seq: a.offset ?? 0, comp: start }, { seq: (a.offset ?? 0) + (a.duration ?? 0), comp: end }] : []));
    const t = asSeq(pick([int(0, 200) * FRAME, ...edges.map((e) => e.seq)]));
    const m = seqToCompMapper(taus, "SEQ"), first = toOutput(compSegs(taus), "SEQ", t)[0];
    expect(m.toComp(t)).toBe(first ?? null);
    const near = m.toCompClamped(t);
    if (first !== undefined) expect(near).toEqual({ compTime: first, outside: false });
    else if (near && !taus.some((x) => x.isBlocked)) {
      const off = Math.min(...edges.map((e) => Math.abs(e.seq - t)));
      expect([near.outside, edges.filter((e) => Math.abs(e.seq - t) === off).map((e) => e.comp)]).toEqual([true, expect.arrayContaining([near.compTime])]);
    } else expect(near === null).toBe(edges.length === 0);
    expect([seqToCompMapper(taus, "OTHER").toCompClamped(t), seqToCompMapper(taus, undefined).toComp(t)]).toEqual([null, null]);
  });
});

describe("one timeline played through another", () => {
  /** Clips, at any speed, that cite a clock `frames` long. */
  const over = (frames: number): Tau[] =>
    upTo(int(1, 5)).map(() => {
      const speed = pick(frames > 1 ? [0.5, 1, 2] : [0.5, 1]), n = int(1, Math.min(12, Math.floor(frames / speed)));
      return rng() < 0.15 ? makeTau({ text: "\n", duration: n * FRAME, gain: 0 }) : makeTau({ text: "x", mediaRefId: "M", offset: asRef(int(0, Math.floor(frames - n * speed)) * FRAME), duration: n * FRAME * speed, speed });
    });
  const stack = () => {
    const track = someClips(["R"]), t = Math.max(1, film(track).length);
    const seq = over(t), s = film(seq).length, comp = over(s);
    return { track: compSegs(track), seq: compSegs(seq), comp: compSegs(comp), frames: film(comp).length };
  };

  always("COMPOSE: at an instant, what the inner one plays at the instant the outer one plays", () => {
    const { seq, comp, frames } = stack();
    const through = (outer: Seg[], inner: Seg[]) => upTo(frames).map((k) => {
      const mid = toSource(outer, k * FRAME);
      return mid && toSource(inner, mid.t);
    });
    expect(show(compose<number, number, number>(comp, seq), frames)).toEqual(through(comp, seq));
  });

  always("COMPOSE is associative: composition through sequence through recording, either way round", () => {
    const { track, seq, comp } = stack();
    expect(compose<number, number, number>(compose<number, number, number>(comp, seq), track)).toEqual(compose<number, number, number>(comp, compose<number, number, number>(seq, track)));
  });

  always("the DIRECT CLOCK changes nothing", () => {
    const track = trackSegs(someTrack()), anon = track.map((s) => ({ ...s, refId: "" }));
    expect(compose<number, number, number>(track, DIRECT_CLOCK)).toEqual(anon);
    const a = asSeq(int(0, 40) * FRAME), b = asSeq(a + int(1, 20) * FRAME);
    expect([seqToTrack(DIRECT_CLOCK, a), trackToSeq(DIRECT_CLOCK, asTrack(a))]).toEqual([a, a]);
    expect([seqSpanToTrack(DIRECT_CLOCK, a, b), srcSpanToSeq(DIRECT_CLOCK, asTrack(a), asTrack(b)), seqWindowToSrc(DIRECT_CLOCK, a, b)]).toEqual([{ t0: a, t1: b }, { s0: a, s1: b }, { s0: a, s1: b }]);
  });
});

describe("a track's clock", () => {
  always("down and up again: a point is the film's frame, and comes back to where the recording is first heard", () => {
    const taus = someTrack(), segs = trackSegs(taus);
    film(taus).forEach((fr, k) => {
      const t = seqToTrack(segs, asSeq(k * FRAME));
      expect(t).toBe(fr?.t ?? null);
      if (t !== null) expect(trackToSeq(segs, t)).toBe(toOutput(segs, "R", t)[0]);
    });
    const any = asTrack(int(0, 200) * FRAME);
    expect(trackToSeq(segs, any)).toBe(toOutput(segs, "R", any)[0] ?? null);
  });

  always("IMAGE of a span: from the first thing heard in it to the last, and null when all of it is silent", () => {
    const taus = someTrack(), segs = trackSegs(taus), f = film(taus), a = int(0, f.length - 1), b = int(a + 1, f.length);
    const played = clip(segs, asSeq(a * FRAME), asSeq(b * FRAME));
    const want = played.length ? { t0: played[0].srcStart, t1: played[played.length - 1].srcEnd } : null;
    expect(seqSpanToTrack(segs, asSeq(a * FRAME), asSeq(b * FRAME))).toEqual(want);
    expect(want?.t0).toBe(f.slice(a, b).find((x) => x)?.t);
  });

  always("a span of the recording comes back whole or not at all", () => {
    const taus = someTrack(), segs = trackSegs(taus), t0 = asTrack(int(0, 100) * FRAME), t1 = asTrack(t0 + int(1, 12) * FRAME);
    const on = srcSpanToSeq(segs, t0, t1);
    if (on) expect(seqSpanToTrack(segs, on.s0, on.s1)).toEqual({ t0, t1 });
    else expect(segs.some((s) => s.srcStart <= t0 && t1 <= s.srcEnd)).toBe(false);
  });

  always("a window is read from the one clip playing at its middle, and never past that clip", () => {
    const taus = someTrack(), segs = trackSegs(taus), f = film(taus), mid = int(0, f.length - 1);
    const w = seqWindowToSrc(segs, asSeq(mid * FRAME - 1), asSeq(mid * FRAME + 1)), s = segs.find((x) => x.outStart <= mid * FRAME && mid * FRAME < outEnd(x));
    if (!s) return expect(w).toBeNull();
    expect(w).toEqual({ s0: Math.max(s.srcStart, s.srcStart + (mid * FRAME - 1 - s.outStart) * s.speed), s1: Math.min(s.srcEnd, s.srcStart + (mid * FRAME + 1 - s.outStart) * s.speed) });
  });
});

describe("speed", () => {
  always("is crossed once: seconds recorded, played and recorded again are the same seconds, and a stored 0 or none is 1", () => {
    const d = int(1, 400) * FRAME, speed = pick([undefined, 0, 0.5, 1, 2, 4]), a = { offset: asRef(int(0, 80) * FRAME), speed }, start = asComp(int(0, 80) * FRAME);
    expect(recordedLen(playedLen(d, speed), speed)).toBe(d);
    expect(clipOut(a, start, asRef(a.offset + d)) - start).toBe(playedLen(d, speed));
    expect(clipSrc(a, start, clipOut(a, start, asRef(a.offset + d)))).toBe(a.offset + d);
  });

  always("any speed: up and down again is the same instant, to the nanosecond", () => {
    const segs = compSegs(someClips(["R", "S"], [0.7, 1.1, 1.25, 1.5, 3]));
    for (const s of segs) {
      const t = s.srcStart + (0.01 + 0.98 * rng()) * (s.srcEnd - s.srcStart);
      const outs = toOutput(segs, s.refId, asRef(t));
      expect(outs.length).toBeGreaterThan(0);
      for (const out of outs) expect(toSource(segs, out)?.t).toBeCloseTo(t, 9);
    }
  });
});
