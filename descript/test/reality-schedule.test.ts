/**
 * reality-schedule.test.ts — Gate 1 of client reality playback: pure schedule math.
 *
 * Modeled on preview-schedule.test.ts + fst-derive.test.ts: view segments come from
 * the REAL deriveViewSegments over synthetic comps (so the seg shapes are the ones
 * the client actually holds), and the applyEdits case runs the real edit engine over
 * an in-memory doc (never the live fixture — the plan's hard rule).
 */

import { asTrack, asSeq } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import {
  realityWindow,
  windowEnd,
  deadSpans,
  rebaseWindowSlices,
  mapLaneToRaw,
  mapWindowToRaw,
  REALITY_XFADE,
  type SceneSeg,
  type RefScenes,
} from "../client/reality-schedule.js";
import { trackSegs } from "../lib/coordinate-clock.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { resolveProject, makeTau, makeTrack } from "../lib/doc-helpers.js";
import type {
  ResolvedComposition,
  Tau,
  DescriptDocument,
  AlignmentWord,
  Composition,
  SequenceScene,
  Transcript,
  MediaRef,
  ResolvedProject,
} from "../lib/types.js";
import { asTrackRefId, trackById } from "../lib/id-types";

// ─── seg builders (fst-derive.test.ts style) ─────────────────────────────────

let _id = 0;
function kept(mediaRefId: string, offset: number, duration: number, speed?: number): Tau {
  return {
    id: `k${_id++}`,
    text: { string: "word", attributes: [] },
    audioSegment: { mediaRefId, offset: asTrack(offset), duration, ...(speed != null ? { speed } : {}) },
  };
}
function silence(duration: number): Tau {
  return { id: `s${_id++}`, text: { string: "", attributes: [] }, audioSegment: { offset: asTrack(0), duration } };
}
function comp(taus: Tau[]): ResolvedComposition {
  return { name: "test", taus } as unknown as ResolvedComposition;
}
const segsOf = (taus: Tau[]) => deriveViewSegments(comp(taus), { threshold: 5 });

const TRACKS = { A: ["mic0", "mic1"] };
const XF = REALITY_XFADE;

describe("realityWindow — schedule math", () => {
  it("window fully inside one kept clip → one slice per track, exact srcOffset arithmetic", () => {
    // clip: source [10,20) at comp [0,10)
    const w = realityWindow(segsOf([kept("A", 10, 10)]), TRACKS, 2, 8);
    expect(w.eligible).toBe(true);
    expect(w.trackCount).toBe(2);
    expect(w.windowSlices).toHaveLength(2);
    expect(w.windowDur).toBeCloseTo(6, 9);
    expect(w.seamTimes).toEqual([]);
    for (const tw of w.windowSlices) {
      expect(tw.slices).toHaveLength(1);
      const sl = tw.slices[0];
      expect(sl.srcOffset).toBeCloseTo(12, 9); // 10 + (2 − 0)
      expect(sl.destTime).toBe(0);
      expect(sl.dur).toBeCloseTo(6, 9);
      expect(sl.speed).toBe(1);
      expect(sl.xfadeIn).toBe(0); // hard window start — the server doesn't fade edges
      expect(sl.xfadeOut).toBe(0);
    }
    expect(w.fetchSpans).toEqual([{ ref: "A", s0: 12, s1: 18 }]);
    // rebase onto the fetched buffer
    const rb = rebaseWindowSlices(w.windowSlices, 12);
    expect(rb[0].slices[0].srcOffset).toBeCloseTo(0, 9);
    expect(w.windowSlices[0].slices[0].srcOffset).toBeCloseTo(12, 9); // pure — input untouched
  });

  it("window spanning a cut join → two slices, seam xfades, 5ms overlap, no destTime gap", () => {
    // clips: source [0,4) + [6,10) — a 2s cut between, comp-contiguous at 4
    const w = realityWindow(segsOf([kept("A", 0, 4), kept("A", 6, 4)]), TRACKS, 2, 6);
    expect(w.eligible).toBe(true);
    const sl = w.windowSlices[0].slices;
    expect(sl).toHaveLength(2);
    expect(sl[0].srcOffset).toBeCloseTo(2, 9);
    expect(sl[0].dur).toBeCloseTo(2, 9);
    expect(sl[0].xfadeOut).toBeCloseTo(XF, 12); // fades into the join
    expect(sl[1].srcOffset).toBeCloseTo(6, 9); // the cut's source skip
    expect(sl[1].destTime).toBeCloseTo(2 - XF, 12); // pulled back under slice 1's tail
    expect(sl[1].xfadeIn).toBeCloseTo(XF, 12);
    // no gap on the destTime axis: slice 2 starts exactly XF before slice 1 ends
    expect(sl[0].destTime + sl[0].dur - sl[1].destTime).toBeCloseTo(XF, 12);
    expect(w.windowDur).toBeCloseTo(4 - XF, 12); // the join shrinks the output
    expect(w.seamTimes).toHaveLength(1);
    expect(w.seamTimes[0]).toBeCloseTo(2 - XF / 2, 12);
    expect(w.fetchSpans).toEqual([{ ref: "A", s0: 2, s1: 8 }]);
  });

  it("window starting/ending mid-clip clamps to the window edges", () => {
    const w = realityWindow(segsOf([kept("A", 0, 4), kept("A", 6, 4)]), TRACKS, 3.5, 4.5);
    expect(w.eligible).toBe(true);
    const sl = w.windowSlices[0].slices;
    expect(sl).toHaveLength(2);
    expect(sl[0].srcOffset).toBeCloseTo(3.5, 9);
    expect(sl[0].dur).toBeCloseTo(0.5, 9);
    expect(sl[1].srcOffset).toBeCloseTo(6, 9);
    expect(sl[1].dur).toBeCloseTo(0.5, 9);
  });

  it("window over a fully-silent span → zero slices, full duration held", () => {
    // kept [0,2) then a 4s comp spacer then kept [2,4): window inside the spacer
    const w = realityWindow(segsOf([kept("A", 0, 2), silence(4), kept("A", 2, 2)]), TRACKS, 3, 5);
    expect(w.eligible).toBe(true);
    expect(w.windowSlices).toEqual([]);
    expect(w.trackCount).toBe(0);
    expect(w.fetchSpans).toEqual([]);
    expect(w.windowDur).toBeCloseTo(2, 9); // silence still holds its time
  });

  it("kept–silence–kept window → structural gap (no slice), fades into and out of it", () => {
    const w = realityWindow(segsOf([kept("A", 0, 2), silence(1), kept("A", 2, 2)]), TRACKS, 1, 4);
    expect(w.eligible).toBe(true);
    const sl = w.windowSlices[0].slices;
    expect(sl).toHaveLength(2); // the silence emits NOTHING — a cut is absent, not a dip
    expect(sl[0].dur).toBeCloseTo(1, 9);
    expect(sl[0].xfadeOut).toBeCloseTo(XF, 12); // fade into the silence join
    expect(sl[1].xfadeIn).toBeCloseTo(XF, 12); // fade out of it
    // layout: audio[1,2) + silence[2,3) + audio[3,4), each join overlapping 5ms
    expect(sl[1].destTime).toBeCloseTo(1 + 1 - 2 * XF, 12);
    expect(w.windowDur).toBeCloseTo(3 - 2 * XF, 12);
    expect(w.seamTimes).toEqual([]); // silence joins are not cut joins
  });

  it("speed≠1 tau in window → eligible=false", () => {
    const w = realityWindow(segsOf([kept("A", 0, 4), kept("A", 6, 4, 2)]), TRACKS, 2, 6);
    expect(w.eligible).toBe(false);
    expect(w.reason).toBe("speed");
    // …but a window that avoids the sped clip stays eligible
    const ok = realityWindow(segsOf([kept("A", 0, 4), kept("A", 6, 4, 2)]), TRACKS, 0, 4);
    expect(ok.eligible).toBe(true);
  });

  it("multi-ref window and unknown-lane refs → eligible=false", () => {
    const multi = realityWindow(segsOf([kept("A", 0, 4), kept("B", 0, 4)]), { A: ["m"], B: ["m"] }, 2, 6);
    expect(multi.eligible).toBe(false);
    expect(multi.reason).toBe("multi-ref");
    const noLanes = realityWindow(segsOf([kept("Z", 0, 4)]), TRACKS, 0, 4);
    expect(noLanes.eligible).toBe(false);
    expect(noLanes.reason).toBe("no lanes");
  });
});

// ─── Handoff C: seq→raw mapping (mapLaneToRaw / mapWindowToRaw) ──────────────

describe("mapLaneToRaw — the seq→raw clock hop", () => {
  const slice = (srcOffset: number, destTime: number, dur: number, f?: { in?: number; out?: number }) => ({
    srcOffset,
    destTime,
    dur,
    speed: 1,
    xfadeIn: f?.in ?? 0,
    xfadeOut: f?.out ?? 0,
  });

  it("null scene (standalone-ref convention) is identity passthrough", () => {
    const sl = [slice(12, 0, 6, { in: 0, out: XF })];
    const out = mapLaneToRaw(sl, null);
    expect(out).toEqual(sl);
    expect(out[0]).not.toBe(sl[0]); // copies, not aliases
  });

  it("identity-shaped scene seg maps to the same raw span", () => {
    const scene: SceneSeg[] = [{ refId: "raw", outStart: asSeq(0), srcStart: asTrack(0), srcEnd: asTrack(100), speed: 1 }];
    const out = mapLaneToRaw([slice(12, 0, 6)], scene);
    expect(out).toHaveLength(1);
    expect(out[0].srcOffset).toBeCloseTo(12, 12);
    expect(out[0].dur).toBeCloseTo(6, 12);
    expect(out[0].destTime).toBe(0);
  });

  it("empty scene ([] = all-blocked) emits no slices — silence, never identity", () => {
    expect(mapLaneToRaw([slice(12, 0, 6)], [])).toEqual([]);
  });

  it("redact spacer in the scene → hole structurally absent, neighbour raw offsets unchanged, zero fades at splits", () => {
    // scene: raw [0,4) at seq [0,4), SPACER seq [4,6), raw [6,10) at seq [6,10)
    const scene: SceneSeg[] = [
      { refId: "raw", outStart: asSeq(0), srcStart: asTrack(0), srcEnd: asTrack(4), speed: 1 },
      { refId: "raw", outStart: asSeq(6), srcStart: asTrack(6), srcEnd: asTrack(10), speed: 1 },
    ];
    const out = mapLaneToRaw([slice(1, 0, 8, { in: XF, out: XF })], scene);
    expect(out).toHaveLength(2);
    // head part: raw offset EXACTLY the seq offset (unchanged by the downstream spacer)
    expect(out[0].srcOffset).toBeCloseTo(1, 12);
    expect(out[0].dur).toBeCloseTo(3, 12);
    expect(out[0].destTime).toBeCloseTo(0, 12);
    // tail part: raw 6, landing at destTime 5 (the spacer occupies seq [4,6) — silence
    // in the OUTPUT, so dest advances through it while no slice covers it)
    expect(out[1].srcOffset).toBeCloseTo(6, 12);
    expect(out[1].dur).toBeCloseTo(3, 12);
    expect(out[1].destTime).toBeCloseTo(5, 12);
    // fades: the slice's own edges survive on the edge parts; the split points are
    // scene sample-joins — explicit ZERO (readSeqWindow places samples, no fades)
    expect(out[0].xfadeIn).toBeCloseTo(XF, 12);
    expect(out[0].xfadeOut).toBe(0);
    expect(out[1].xfadeIn).toBe(0);
    expect(out[1].xfadeOut).toBeCloseTo(XF, 12);
  });

  it("offset scene tau → exact raw offset arithmetic", () => {
    const scene: SceneSeg[] = [{ refId: "raw", outStart: asSeq(0), srcStart: asTrack(50), srcEnd: asTrack(60), speed: 1 }];
    const out = mapLaneToRaw([slice(2, 0, 6)], scene);
    expect(out).toHaveLength(1);
    expect(out[0].srcOffset).toBeCloseTo(52, 12);
    expect(out[0].dur).toBeCloseTo(6, 12);
  });

  it("sped scene tau → srcOffset/dur/speed arithmetic exact (slice speed × scene speed)", () => {
    // scene: raw [20,30) at speed 2 → seq [0,5)
    const scene: SceneSeg[] = [{ refId: "raw", outStart: asSeq(0), srcStart: asTrack(20), srcEnd: asTrack(30), speed: 2 }];
    const out = mapLaneToRaw([slice(1, 0.5, 2)], scene);
    expect(out).toHaveLength(1);
    expect(out[0].srcOffset).toBeCloseTo(22, 12); // 20 + 1×2
    expect(out[0].dur).toBeCloseTo(4, 12); // (3−1)×2 raw seconds
    expect(out[0].speed).toBeCloseTo(2, 12); // 1 × 2
    expect(out[0].destTime).toBeCloseTo(0.5, 12); // output placement untouched
  });

  it("scene cut join (contiguous seq, discontiguous raw) splits with zero fades", () => {
    const scene: SceneSeg[] = [
      { refId: "raw", outStart: asSeq(0), srcStart: asTrack(0), srcEnd: asTrack(4), speed: 1 },
      { refId: "raw", outStart: asSeq(4), srcStart: asTrack(9), srcEnd: asTrack(13), speed: 1 }, // hard sample join at seq 4
    ];
    const out = mapLaneToRaw([slice(2, 0, 4)], scene);
    expect(out).toHaveLength(2);
    expect(out[0].srcOffset).toBeCloseTo(2, 12);
    expect(out[1].srcOffset).toBeCloseTo(9, 12);
    expect(out[1].destTime).toBeCloseTo(2, 12); // no gap, no overlap — sample placement
    expect(out[0].xfadeOut).toBe(0);
    expect(out[1].xfadeIn).toBe(0);
  });
});

describe("mapWindowToRaw — per-lane divergence over a RealityWindow", () => {
  it("maps each lane through ITS OWN scene; a redact is a hole in one lane only", () => {
    const rw = realityWindow(segsOf([kept("A", 0, 10)]), TRACKS, 1, 9);
    expect(rw.eligible).toBe(true);
    const scenes: RefScenes = {
      A: [
        null, // mic0: identity
        [
          { refId: "raw", outStart: asSeq(0), srcStart: asTrack(0), srcEnd: asTrack(4), speed: 1 },
          { refId: "raw", outStart: asSeq(6), srcStart: asTrack(6), srcEnd: asTrack(10), speed: 1 },
        ], // mic1: redact spacer over seq [4,6)
      ],
    };
    const out = mapWindowToRaw(rw, scenes);
    expect(out.eligible).toBe(true);
    const lane0 = out.windowSlices.find((tw) => tw.trackIdx === 0)!;
    const lane1 = out.windowSlices.find((tw) => tw.trackIdx === 1)!;
    expect(lane0.slices).toHaveLength(1); // identity lane plays straight through
    expect(lane1.slices).toHaveLength(2); // the redact hole splits this lane only
    expect(lane1.slices[0].srcOffset).toBeCloseTo(1, 12);
    expect(lane1.slices[1].srcOffset).toBeCloseTo(6, 12);
    expect(lane1.slices[1].destTime).toBeCloseTo(5, 12);
    // fetchSpans is the union RAW span
    expect(out.fetchSpans).toEqual([{ ref: "A", s0: 1, s1: 9 }]);
    // trackCount (the 1/√N scale) is untouched — a silent lane still counts
    expect(out.trackCount).toBe(2);
  });

  it("a ref with no scene entry is refused, never identity-guessed", () => {
    const rw = realityWindow(segsOf([kept("A", 0, 10)]), TRACKS, 1, 9);
    const out = mapWindowToRaw(rw, {});
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("no scenes");
  });

  it("ineligible and zero-slice windows pass through untouched", () => {
    const multi = realityWindow(segsOf([kept("A", 0, 4), kept("B", 0, 4)]), { A: ["m"], B: ["m"] }, 2, 6);
    expect(mapWindowToRaw(multi, {})).toBe(multi);
    const silent = realityWindow(segsOf([kept("A", 0, 2), silence(4), kept("A", 2, 2)]), TRACKS, 3, 5);
    expect(mapWindowToRaw(silent, {})).toBe(silent);
  });
});

// ─── post-applyEdits re-derivation (the real edit engine, in-memory doc) ─────

function word(w: string, start: number, end: number): AlignmentWord {
  return { word: w, startTime: start, endTime: end };
}

function makeComp(name: string, taus: { id?: string; text: string; mediaRefId: string; offset: number; duration: number }[]): Composition {
  const builtTaus = taus.map((t) =>
    Object.assign(makeTau({ text: t.text, mediaRefId: t.mediaRefId, offset: asTrack(t.offset), duration: t.duration }), t.id ? { id: t.id } : {}),
  );
  return {
    id: crypto.randomUUID(),
    name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    type: "composition",
    timeline: {
      id: crypto.randomUUID(),
      superTau: { id: crypto.randomUUID(), type: "superTau", taus: builtTaus, effects: [], gain: 1, pan: 0 },
      noAudioTrack: makeTrack("noAudioTrack"),
      cards: makeTrack("cardTrack"),
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
    },
  };
}

function makeScene(sceneId: string, mediaRefId: string, taus: { text: string; offset: number; duration: number }[]): SequenceScene {
  return {
    id: sceneId,
    name: "Track",
    type: "sequence",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: taus.map((t) => makeTau({ text: t.text, mediaRefId, offset: asTrack(t.offset), duration: t.duration })),
      },
    },
  };
}

function makeTranscript(mediaRefId: string, text: string): Transcript {
  return {
    id: crypto.randomUUID(),
    name: "Transcript",
    type: "transcript",
    transcriptVoiceoverRefId: mediaRefId,
    timeline: {
      id: crypto.randomUUID(),
      superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 })] },
    },
  };
}

function makeMediaRef(id: string, alignment: AlignmentWord[], opts?: { trackSceneIds?: string[] }): MediaRef {
  return {
    id,
    audio: { duration: 100, ...(opts?.trackSceneIds ? { trackSceneIds: opts.trackSceneIds } : {}) },
    voiceover: { metadata: { alignment } },
  };
}

function buildProject(compositions: Composition[]): ResolvedProject {
  const alignment = Array.from({ length: 20 }, (_, i) => word(`w${i}`, i * 0.5, i * 0.5 + 0.5));
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [makeMediaRef("track-1", alignment), makeMediaRef("combined-1", alignment, { trackSceneIds: ["scene-1"] })] },
    compositions,
    sequenceScenes: [makeScene("scene-1", "track-1", [{ text: "all\n", offset: 0, duration: 10 }])],
    transcripts: [makeTranscript("track-1", "transcript\n"), makeTranscript("combined-1", "combined\n")],
    voices: [],
  };
  return resolveProject(doc);
}

describe("realityWindow — post-applyEdits re-derivation", () => {
  it("a cut applied via the real engine removes the span and shifts later slices left", () => {
    // One 10s clip over combined-1 source [0,10). Cut source [4,6) via the real
    // engine, re-derive, re-window: the removed span is absent, the tail slice reads
    // source 6 but lands 2s earlier on the comp/dest axis.
    const project = buildProject([makeComp("c", [{ id: "tau-1", text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 10 }])]);
    const tracks = { "combined-1": ["mic0"] };

    const before = realityWindow(deriveViewSegments(project.compositions[0], { threshold: 5 }), tracks, 0, 10);
    expect(before.eligible).toBe(true);
    expect(before.windowSlices[0].slices).toHaveLength(1);
    expect(before.windowDur).toBeCloseTo(10, 9);

    const after = applyFstEdit(project, { op: "cut", comp: "c", s0: asTrack(4), s1: asTrack(6) });
    const segs = deriveViewSegments(after.compositions[0], { threshold: 5 });
    const w = realityWindow(segs, tracks, 0, 8); // comp shortened by exactly the cut
    expect(w.eligible).toBe(true);
    const sl = w.windowSlices[0].slices;
    expect(sl).toHaveLength(2);
    // the removed source span [4,6) is structurally absent
    for (const s of sl) {
      const sEnd = s.srcOffset + s.dur;
      expect(s.srcOffset >= 6 || sEnd <= 4 + 1e-9).toBe(true);
    }
    // head slice unchanged; tail slice pulled left by exactly the cut length (minus
    // the join's 5ms overlap) and reading from source 6
    expect(sl[0].srcOffset).toBeCloseTo(0, 9);
    expect(sl[0].dur).toBeCloseTo(4, 9);
    expect(sl[1].srcOffset).toBeCloseTo(6, 9);
    expect(sl[1].destTime).toBeCloseTo(4 - XF, 12);
    expect(sl[1].dur).toBeCloseTo(4, 9);
    expect(w.windowDur).toBeCloseTo(8 - XF, 12);
  });

  it("a track redact/restore via the real engine re-derives the seq→raw mapping", () => {
    // The Handoff C loop: redact a span on the TRACK scene (comp geometry untouched),
    // re-resolve the scene, and assert the raw mapping grows a hole exactly there —
    // then restore it and assert the mapping is whole again. In-memory doc only.
    const project = buildProject([makeComp("c", [{ id: "tau-1", text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 10 }])]);
    const laneScene = (p: ResolvedProject): SceneSeg[] => {
      const taus = p.tracks[0].scene.timeline.superTau.taus;
      expect(taus.length).toBeGreaterThan(0);
      return trackSegs(taus);
    };
    const winSlice = [{ srcOffset: 1, destTime: 0, dur: 8, speed: 1, xfadeIn: 0, xfadeOut: 0 }];

    // pre-edit: the scene is a single identity-shaped seg → one contiguous raw slice
    const before = mapLaneToRaw(winSlice, laneScene(project));
    expect(before).toHaveLength(1);
    expect(before[0].srcOffset).toBeCloseTo(1, 9);
    expect(before[0].dur).toBeCloseTo(8, 9);

    // redact seq/source [4,6) on the track — comp length must NOT change (spacer holds it)
    const redacted = applyFstEdit(project, { op: "redact", clock: "track", track: trackById(asTrackRefId("track-1")), s0: asTrack(4), s1: asTrack(6) });
    const holed = mapLaneToRaw(winSlice, laneScene(redacted));
    expect(holed).toHaveLength(2);
    // the silenced span is structurally absent; neighbours' raw offsets unchanged
    for (const s of holed) {
      const e = s.srcOffset + s.dur;
      expect(s.srcOffset >= 6 - 1e-9 || e <= 4 + 1e-9).toBe(true);
    }
    expect(holed[0].srcOffset).toBeCloseTo(1, 9);
    expect(holed[0].dur).toBeCloseTo(3, 9);
    expect(holed[1].srcOffset).toBeCloseTo(6, 9);
    expect(holed[1].destTime).toBeCloseTo(5, 9); // dest advances THROUGH the silence
    // split points are scene joins — explicit zero fades, never inferred
    expect(holed[0].xfadeOut).toBe(0);
    expect(holed[1].xfadeIn).toBe(0);

    // restore the same span — the mapping is whole again (possibly as split-but-
    // contiguous parts; assert coverage and continuity, not part count)
    const restored = applyFstEdit(redacted, { op: "restore", track: trackById(asTrackRefId("track-1")), s0: asSeq(4), s1: asSeq(6) });
    const whole = mapLaneToRaw(winSlice, laneScene(restored));
    expect(whole.length).toBeGreaterThan(0);
    expect(whole[0].srcOffset).toBeCloseTo(1, 9);
    let raw = whole[0].srcOffset;
    let dest = whole[0].destTime;
    for (const s of whole) {
      expect(s.srcOffset).toBeCloseTo(raw, 9); // raw-contiguous
      expect(s.destTime).toBeCloseTo(dest, 9); // dest-contiguous
      raw += s.dur;
      dest += s.dur / s.speed;
    }
    expect(raw).toBeCloseTo(9, 9); // covers seq [1,9) == raw [1,9)
  });
});

describe("windowEnd — one recording to a window", () => {
  const segs = segsOf([kept("N", 0, 20), silence(2), kept("A", 0, 100), kept("A", 200, 30), kept("N", 50, 10)]);
  const ends = (win: number): number[] => { const out = [0]; while (out.at(-1)! < 162) out.push(windowEnd(segs, out.at(-1)!, 162, win)); return out; };
  it("ends after its length, or where another recording starts, or with the comp", () => {
    expect(ends(60)).toEqual([0, 22, 82, 142, 152, 162]);
  });
  it("so that every window of the comp has a local schedule", () => {
    const at = ends(60), tracks = { N: ["mic"], A: ["mic0", "mic1"] };
    expect(at.slice(0, -1).map((c, i) => realityWindow(segs, tracks, c, at[i + 1]).eligible)).toEqual([true, true, true, true, true]);
  });
  const near = segsOf([kept("A", 0, 59), silence(2), kept("A", 60, 60)]);
  it.each([
    ["in a pause: inside the clip before it", near, 0, 58.5],
    ["just before one", near, -1.01, 58.5],
    ["just after one", near, 1.01, 58.5],
    ["in the second of two side by side", segsOf([kept("A", 0, 59), silence(0.5), silence(2), kept("A", 60, 60)]), 0, 58.5],
    ["after a short clip: at its middle", segsOf([kept("A", 0, 59), kept("A", 80, 0.4), silence(2), kept("A", 100, 60)]), 0, 59.2],
    ["well clear of one: where it would", near, -2, 58],
    ["in a pause too soon after the start: where it would", near, 58.2, 60.2 + 58],
  ])("ends %s", (_, segs, c0, end) => {
    expect(windowEnd(segs, c0, 1000, 60)).toBeCloseTo(end, 9);
  });
  it("a pause longer than a window is played in several", () => {
    const long = segsOf([kept("A", 0, 10), silence(200), kept("A", 10, 10)]);
    const at = [0]; while (at.at(-1)! < 220) at.push(windowEnd(long, at.at(-1)!, 220, 60));
    expect(at).toEqual([0, 9.5, 69.5, 129.5, 189.5, 220]);
  });
});

describe("deadSpans — where a window plays nothing", () => {
  const A2 = { A: ["mic0", "mic1"] };
  const dead = (taus: Tau[], c0: number, c1: number, scenes: RefScenes = { A: [null, null] }) => deadSpans(mapWindowToRaw(realityWindow(segsOf(taus), A2, c0, c1), scenes)).map((g) => g.map((t) => Number(t.toFixed(3))));
  /** a lane muted from a to b */
  const muted = (a: number, b: number): SceneSeg[] => [[0, a], [b, 100]].map(([from, to]) => ({ refId: "raw", outStart: asSeq(from), srcStart: asTrack(from), srcEnd: asTrack(to), speed: 1 }));
  it("a pause, from the end of one fade to the start of the next, as the joins move it", () => {
    expect(dead([kept("A", 0, 2), kept("A", 5, 2), silence(1), kept("A", 7, 2)], 0, 7)).toEqual([[4 - XF, 5 - 3 * XF]]);
  });
  it("a pause at an end of the window, and one that fills it", () => {
    const taus = [kept("A", 0, 2), silence(4), kept("A", 2, 2)];
    expect(dead(taus, 4, 7)).toEqual([[0, 2 - XF]]);
    expect(dead(taus, 1, 3)).toEqual([[1, 2 - XF]]);
    expect(dead(taus, 3, 5)).toEqual([[0, 2]]);
  });
  it("where both lanes are muted, and not where one of them still plays", () => {
    expect(dead([kept("A", 0, 10)], 0, 10, { A: [muted(2, 4), null] })).toEqual([]);
    expect(dead([kept("A", 0, 10)], 0, 10, { A: [muted(2, 4), muted(3.5, 6)] })).toEqual([[3.5, 4]]);
    expect(dead([kept("A", 0, 10)], 0, 10, { A: [muted(2, 4), muted(3.98, 6)] }), "too short to hear").toEqual([]);
  });
  it("none for a cut", () => {
    expect(dead([kept("A", 0, 2), kept("A", 5, 2)], 0, 4)).toEqual([]);
  });
});
