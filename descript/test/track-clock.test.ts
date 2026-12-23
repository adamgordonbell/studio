/**
 * track-clock.test.ts — sequence ↔ track-source translation (lib/audio/track-clock.ts).
 *
 * The scene shapes under test mirror the real failure (ep122 "122 final", src
 * ~134:29): a length-preserving spacer (redact) where sequence time maps to
 * nothing, and a SHIFTED clip whose timeline position ≠ source offset — the two
 * ways the sequence clock and the raw WAV clock diverge.
 */

import { asComp, asSeq, asTrack, type CompT, type SeqT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { trackSlots, type TrackSeg } from "../lib/coordinate-clock.js";
import { seqToTrack, trackToSeq, seqSpanToTrack, requireSeqSpanToTrack, srcSpanToSeq, seqWindowToSrc, sceneClocks, requireClock, rawSpanToComp, DIRECT_CLOCK, spansAsPlayedOn } from "../lib/audio/track-clock.js";
import type { ResolvedProject, TrackTau } from "../lib/types.js";
import { asTrackName } from "../lib/id-types";

const audio = (offset: number, duration: number, gain?: number): TrackTau =>
  ({
    id: `t${offset}`,
    audioSegment: { mediaRefId: "ref1", offset, duration, ...(gain != null ? { gain } : {}) },
    text: { string: "" },
  }) as unknown as TrackTau;
const spacer = (duration: number): TrackTau =>
  ({ id: `sp${duration}`, audioSegment: { offset: 0, duration }, text: { string: "" } }) as unknown as TrackTau;

/** audible segs the way sceneClocks builds them (audio slots, gain > 0) */
const segsOf = (taus: TrackTau[]): TrackSeg[] => {
  const out: TrackSeg[] = [];
  for (const s of trackSlots(taus)) {
    if (s.kind === "audio" && (s.tau.audioSegment?.gain ?? 1) > 0) out.push(s.seg);
  }
  return out;
};

// identity layout with a redact: audio [0,10) | spacer 2s (redacted src 10–12) | audio [12,20)
const REDACTED = segsOf([audio(0, 10), spacer(2), audio(12, 8)]);
// shifted clip: audio [0,10) | spacer 3s | audio [11,12) — src 11 plays at timeline 13 (drift +2)
const SHIFTED = segsOf([audio(0, 10), spacer(3), audio(11, 1)]);

describe("seqToTrack", () => {
  it("is identity without a map", () => {
    expect(seqToTrack(DIRECT_CLOCK, asSeq(5))).toBe(5);
  });
  it("maps identity regions through, and spacers to null", () => {
    expect(seqToTrack(REDACTED, asSeq(5))).toBeCloseTo(5);
    expect(seqToTrack(REDACTED, asSeq(11))).toBeNull(); // inside the redact spacer
    expect(seqToTrack(REDACTED, asSeq(13))).toBeCloseTo(13); // length-preserving → identity resumes
  });
  it("maps a shifted clip to its true source instant", () => {
    expect(seqToTrack(SHIFTED, asSeq(13.5))).toBeCloseTo(11.5); // timeline 13.5 plays src 11.5
    expect(seqToTrack(SHIFTED, asSeq(11.5))).toBeNull(); // the raw instant 11.5 does NOT play at seq 11.5
  });
  it("treats gain-0 taus as silent", () => {
    const muted = segsOf([audio(0, 10), audio(10, 2, 0), audio(12, 8)]);
    expect(seqToTrack(muted, asSeq(11))).toBeNull();
  });
});

describe("seqSpanToTrack", () => {
  it("is identity without a map", () => {
    expect(seqSpanToTrack(DIRECT_CLOCK, asSeq(5), asSeq(7))).toEqual({ t0: 5, t1: 7 });
  });
  it("maps a span inside one playing stretch", () => {
    const r = seqSpanToTrack(SHIFTED, asSeq(13.2), asSeq(13.8))!;
    expect(r.t0).toBeCloseTo(11.2);
    expect(r.t1).toBeCloseTo(11.8);
  });
  it("an end inside a spacer steps INWARD — never the sequence value", () => {
    // SHIFTED: seq [0,10) plays track 0–10, seq [10,13) is a spacer, seq [13,14) plays track 11–12.
    // The span ends at seq 12, in the spacer: the last instant the track plays is seq 10 = track 10.
    const tail = seqSpanToTrack(SHIFTED, asSeq(8), asSeq(12))!;
    expect(tail.t0).toBeCloseTo(8);
    expect(tail.t1).toBeCloseTo(10); // the old `?? seqT` gave 12 here
    // The span starts in the spacer: the first playing instant is seq 13 = track 11.
    const head = seqSpanToTrack(SHIFTED, asSeq(11), asSeq(13.5))!;
    expect(head.t0).toBeCloseTo(11); // track 11, which is NOT what plays at seq 11
    expect(head.t1).toBeCloseTo(11.5);
  });
  it("a span across a spacer runs from the first playing instant to the last", () => {
    const r = seqSpanToTrack(SHIFTED, asSeq(9), asSeq(13.5))!;
    expect(r.t0).toBeCloseTo(9);
    expect(r.t1).toBeCloseTo(11.5);
  });
  it("is null when the track plays nothing in the span, and the require form throws", () => {
    expect(seqSpanToTrack(SHIFTED, asSeq(10.5), asSeq(12.5))).toBeNull();
    expect(() => requireSeqSpanToTrack(SHIFTED, asSeq(10.5), asSeq(12.5), "test")).toThrow(/refusing to guess/);
  });
});

describe("trackToSeq", () => {
  it("is identity without a map", () => {
    expect(trackToSeq(DIRECT_CLOCK, asTrack(5))).toBe(5);
  });
  it("maps kept material and nulls cut material", () => {
    expect(trackToSeq(REDACTED, asTrack(5))).toBeCloseTo(5);
    expect(trackToSeq(REDACTED, asTrack(11))).toBeNull(); // redacted out
    expect(trackToSeq(SHIFTED, asTrack(11.5))).toBeCloseTo(13.5); // shifted forward
  });
});

describe("seqWindowToSrc", () => {
  it("is identity without a map", () => {
    expect(seqWindowToSrc(DIRECT_CLOCK, asSeq(1), asSeq(2))).toEqual({ s0: 1, s1: 2 });
  });
  it("maps a window fully inside a seg unclamped", () => {
    expect(seqWindowToSrc(REDACTED, asSeq(4.97), asSeq(5.03))).toEqual({ s0: 4.97, s1: 5.03 });
  });
  it("clamps a window straddling a gap edge to the played side", () => {
    // centre at 9.99 (played), window reaches into the redact spacer at 10 —
    // the read must stop at the seg edge, never into the silenced raw audio
    const w = seqWindowToSrc(REDACTED, asSeq(9.96), asSeq(10.02))!;
    expect(w.s0).toBeCloseTo(9.96);
    expect(w.s1).toBeCloseTo(10);
  });
  it("nulls a window centred in a gap — even at its exact endpoints", () => {
    expect(seqWindowToSrc(REDACTED, asSeq(10.97), asSeq(11.03))).toBeNull();
    // the redacted-finding resurrection case: centres AT the gap boundaries,
    // where point-mapping still resolved but most of the window was silenced
    const atStart = seqWindowToSrc(REDACTED, asSeq(10 - 0.03), asSeq(10 + 0.03));
    if (atStart) expect(atStart.s1).toBeLessThanOrEqual(10 + 1e-6);
    const atEnd = seqWindowToSrc(REDACTED, asSeq(12 - 0.03), asSeq(12 + 0.03));
    if (atEnd) expect(atEnd.s0).toBeGreaterThanOrEqual(12 - 1e-6);
  });
});

describe("srcSpanToSeq", () => {
  it("maps a span inside one seg, nulls one that crosses a cut", () => {
    expect(srcSpanToSeq(REDACTED, asTrack(13), asTrack(14))).toEqual({ s0: 13, s1: 14 });
    expect(srcSpanToSeq(REDACTED, asTrack(9), asTrack(13))).toBeNull(); // straddles the redact
    const m = srcSpanToSeq(SHIFTED, asTrack(11.2), asTrack(11.8))!;
    expect(m.s0).toBeCloseTo(13.2);
    expect(m.s1).toBeCloseTo(13.8);
  });
  it("is identity without a map", () => {
    expect(srcSpanToSeq(DIRECT_CLOCK, asTrack(1), asTrack(2))).toEqual({ s0: 1, s1: 2 });
  });
});

// ─── sceneClocks / requireClock — fail loudly, don't identity-fall ────────────
//
// The class the ep122 don-displacement bug belonged to: a real track that never
// makes it into the clock map (a name/meta mismatch, or a missing timeline) whose
// consumers then silently identity-map and displace its audio/words/labels.

const mkTrack = (taus: TrackTau[], speakerId?: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { name: "trk", timeline: { superTau: { taus } } },
    mediaRef: { id: "m", name: "m" },
    formattedWords: [{ bare: "hi", startTime: 0, endTime: 1, ...(speakerId ? { speaker: { speakerId } } : {}) }],
  }) as unknown as ResolvedProject["tracks"][number];

const mkProject = (
  tracks: ResolvedProject["tracks"],
  names: Record<string, string> = {},
): ResolvedProject =>
  ({ tracks, voiceMap: { byId: new Map(Object.entries(names)) } }) as unknown as ResolvedProject;

describe("sceneClocks", () => {
  it("keys a speaker-carrying track's clock by its resolved name", () => {
    const clocks = sceneClocks(mkProject([mkTrack([audio(0, 10)], "s1")], { s1: "adam" }));
    expect(clocks.has(asTrackName("adam"))).toBe(true);
    expect(clocks.get(asTrackName("adam"))).toHaveLength(1);
  });

  it("THROWS when a track has audio taus but resolves no speaker (would be silently dropped)", () => {
    expect(() => sceneClocks(mkProject([mkTrack([audio(0, 10)])]))).toThrow(
      /audio taus but no resolvable speaker/,
    );
    expect(() => sceneClocks(mkProject([mkTrack([audio(0, 10)])]))).toThrow(/displace/);
  });

  it("skips a spacer-only (no-audio) track without throwing — nothing to look up", () => {
    expect(sceneClocks(mkProject([mkTrack([spacer(5)])])).size).toBe(0);
  });
});

describe("requireClock", () => {
  it("returns a present clock, including a present-but-empty one", () => {
    const segs = REDACTED;
    expect(requireClock(new Map([[asTrackName("adam"), segs]]), asTrackName("adam"), "test")).toBe(segs);
    expect(requireClock(new Map([[asTrackName("adam"), []]]), asTrackName("adam"), "test")).toEqual([]); // all-cut is a valid clock
  });

  it("THROWS on an absent key, naming the track and the consequence", () => {
    const clocks = new Map([[asTrackName("adam"), REDACTED]]);
    expect(() => requireClock(clocks, asTrackName("don"), "labelsToSequence")).toThrow(/track "don" has no scene clock/);
    expect(() => requireClock(clocks, asTrackName("don"), "labelsToSequence")).toThrow(/displaced to raw source time/);
    expect(() => requireClock(clocks, asTrackName("don"), "labelsToSequence")).toThrow(/labelsToSequence/);
  });
});

// ─── rawSpanToComp (extracted from the inline rawJump in fst-serve /history) ───

describe("rawSpanToComp", () => {
  const clocks = new Map([[asTrackName("adam"), REDACTED]]); // audio src[0,10) | redacted 10–12 | audio src[12,20)
  const id = (seqT: SeqT): CompT | null => asComp(seqT); // seq==comp for this fixture

  it("maps a raw source point through the clock to comp time", () => {
    expect(rawSpanToComp(clocks, asTrackName("adam"), id, asTrack(5))).toBeCloseTo(5, 6);
    expect(rawSpanToComp(clocks, asTrackName("adam"), id, asTrack(15))).toBeCloseTo(15, 6);
  });

  it("returns null for a track with no clock", () => {
    expect(rawSpanToComp(clocks, asTrackName("nobody"), id, asTrack(5))).toBeNull();
  });

  it("probes OUTWARD from a silenced gap and lands near its edge", () => {
    // src 11 is inside the redacted hole (maps to nothing); the outward probe finds src 12
    expect(rawSpanToComp(clocks, asTrackName("adam"), id, asTrack(11))).toBeCloseTo(12, 6);
  });

  it("returns null when the mapped point falls in cut comp material (seqToComp null)", () => {
    expect(rawSpanToComp(clocks, asTrackName("adam"), () => null, asTrack(5))).toBeNull();
  });
});

describe("spansAsPlayedOn", () => {
  const a: TrackSeg[] = [{ outStart: asSeq(0), refId: "a", srcStart: asTrack(0), srcEnd: asTrack(100), speed: 1 }];
  // b: 2 s spacer at 5 s, and b's 20–22 s cut out of the scene
  const b: TrackSeg[] = [
    { outStart: asSeq(0), refId: "b", srcStart: asTrack(0), srcEnd: asTrack(5), speed: 1 },
    { outStart: asSeq(7), refId: "b", srcStart: asTrack(5), srcEnd: asTrack(20), speed: 1 },
    { outStart: asSeq(22), refId: "b", srcStart: asTrack(22), srcEnd: asTrack(100), speed: 1 },
  ];
  const sp = (s: number, e: number) => ({ s: asTrack(s), e: asTrack(e) });
  it("moves a span through the sequence onto the other track's clock", () => {
    const [r] = spansAsPlayedOn(b, a, [sp(10, 11)]); // b's 10–11 plays at seq 12–13 = a's 12–13
    expect(r.s).toBeCloseTo(12, 6);
    expect(r.e).toBeCloseTo(13, 6);
  });
  it("is the identity before the first edit point", () => {
    const [r] = spansAsPlayedOn(b, a, [sp(2, 3)]);
    expect([r.s, r.e]).toEqual([2, 3]);
  });
  it("drops what the source track does not play, keeps the part it does", () => {
    expect(spansAsPlayedOn(b, a, [sp(20.5, 21.5)])).toEqual([]);
    const [r] = spansAsPlayedOn(b, a, [sp(19.5, 20.5)]); // only 19.5–20 plays (seq 21.5–22)
    expect(r.s).toBeCloseTo(21.5, 6);
    expect(r.e).toBeCloseTo(22, 6);
  });
  it("goes the other way too: a's time lands on b's clock", () => {
    const [r] = spansAsPlayedOn(a, b, [sp(12, 13)]);
    expect(r.s).toBeCloseTo(10, 6);
    expect(r.e).toBeCloseTo(11, 6);
  });
});

