/**
 * track-clock.test.ts — sequence ↔ track-source translation (lib/audio/track-clock.ts).
 *
 * The scene shapes under test mirror the real failure (ep122 "122 final", src
 * ~134:29): a length-preserving spacer (redact) where sequence time maps to
 * nothing, and a SHIFTED clip whose timeline position ≠ source offset — the two
 * ways the sequence clock and the raw WAV clock diverge. What holds of every scene is in
 * clock-laws.test.ts.
 */

import { asComp, asSeq, asTrack, type CompT, type SeqT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { trackSlots, type TrackSeg } from "../lib/coordinate-clock.js";
import { requireSeqSpanToTrack, sceneClocks, requireClock, rawSpanToComp, spansAsPlayedOn } from "../lib/audio/track-clock.js";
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

describe("requireSeqSpanToTrack", () => {
  it("throws when the track plays nothing in the span", () => {
    expect(() => requireSeqSpanToTrack(SHIFTED, asSeq(10.5), asSeq(12.5), "test")).toThrow(/refusing to guess/);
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

  it("leaves out a clip muted on its track: it plays nothing", () => {
    const clocks = sceneClocks(mkProject([mkTrack([audio(0, 10), audio(10, 2, 0), audio(12, 8)], "s1")], { s1: "adam" }));
    expect(clocks.get(asTrackName("adam"))).toMatchObject([{ outStart: 0 }, { outStart: 12 }]);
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

