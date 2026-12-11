import { describe, it, expect } from "vitest";
import {
  buildPreviewSchedule,
  bufferKey,
  type PreviewInput,
  type TrackWindowSlices,
} from "../client/preview-schedule.js";

// Two co-timed tracks over a 10s window. A plain no-op window is one full-width
// slice per track sitting at destTime 0. Cut / redact variants mutate this input.
const REF = "seqA";
function track(trackIdx: number, slices: TrackWindowSlices["slices"]): TrackWindowSlices {
  return { trackIdx, bufferKey: bufferKey(REF, trackIdx), slices };
}
function plainWindow(windowDur = 10): PreviewInput {
  return {
    windowDur,
    trackCount: 2,
    windowSlices: [
      track(0, [{ srcOffset: 0, destTime: 0, dur: windowDur, speed: 1 }]),
      track(1, [{ srcOffset: 0, destTime: 0, dur: windowDur, speed: 1 }]),
    ],
  };
}

describe("buildPreviewSchedule", () => {
  it("(a) plain window → contiguous nodes with correct destTime/srcOffset", () => {
    const s = buildPreviewSchedule(plainWindow(10));
    expect(s.nodes).toHaveLength(2);
    expect(s.duration).toBe(10);
    for (const n of s.nodes) {
      expect(n.destTime).toBe(0);
      expect(n.srcOffset).toBe(0);
      expect(n.dur).toBe(10);
      expect(n.playbackRate).toBe(1);
      expect(n.gainEnvelope).toBeUndefined();
      expect(n.xfadeIn).toBe(0); // clean window start
      expect(n.xfadeOut).toBe(0); // single slice → no join
    }
    expect(s.nodes[0].bufferKey).toBe("seqA:0");
    expect(s.nodes[1].bufferKey).toBe("seqA:1");
  });

  it("(b) cut variant → excised span absent, downstream destTime pulled back", () => {
    // Track 0: a cut removes [4,6); the tail plays from source 6s but pulled back to
    // dest 4s. Two slices, second one internal (join) — the [4,6) span has no node.
    const cut: PreviewInput = {
      windowDur: 8, // 10s window minus the 2s excised
      trackCount: 2,
      windowSlices: [
        track(0, [
          { srcOffset: 0, destTime: 0, dur: 4, speed: 1 },
          { srcOffset: 6, destTime: 4, dur: 4, speed: 1 },
        ]),
        track(1, [{ srcOffset: 0, destTime: 0, dur: 8, speed: 1 }]),
      ],
    };
    const s = buildPreviewSchedule(cut);
    const t0 = s.nodes.filter((n) => n.bufferKey === "seqA:0");
    expect(t0).toHaveLength(2);
    // no node covers the excised output span [4,?) sourced from [4,6)
    expect(t0.every((n) => !(n.srcOffset >= 4 && n.srcOffset < 6))).toBe(true);
    // downstream slice pulled back to dest 4, reads source from 6
    expect(t0[1].destTime).toBe(4);
    expect(t0[1].srcOffset).toBe(6);
    expect(t0[1].xfadeIn).toBeGreaterThan(0); // internal cut join crossfades
    expect(t0[0].xfadeOut).toBeGreaterThan(0);
    expect(s.duration).toBe(8);
  });

  it("(c) redact variant → target node carries a 1→0→1 envelope, other track untouched", () => {
    const input = plainWindow(10);
    input.redacts = [{ trackIdx: 0, s0: 3, s1: 6 }];
    const s = buildPreviewSchedule(input);
    const t0 = s.nodes.find((n) => n.bufferKey === "seqA:0")!;
    const t1 = s.nodes.find((n) => n.bufferKey === "seqA:1")!;
    expect(t1.gainEnvelope).toBeUndefined(); // other track untouched
    const env = t0.gainEnvelope!;
    expect(env).toBeDefined();
    // passes at the edges, mutes in the middle
    expect(env[0].v).toBe(1);
    expect(env[env.length - 1].v).toBe(1);
    const zeros = env.filter((p) => p.v === 0);
    expect(zeros.length).toBeGreaterThanOrEqual(2); // the 1→0 ... 0→1 dip floor
    // the muted interval brackets [3,6)
    expect(Math.min(...zeros.map((p) => p.t))).toBeCloseTo(3, 5);
    expect(Math.max(...zeros.map((p) => p.t))).toBeCloseTo(6, 5);
  });

  it("(d) 1/√N in gain for N=2", () => {
    const s = buildPreviewSchedule(plainWindow(10));
    for (const n of s.nodes) expect(n.gain).toBeCloseTo(1 / Math.sqrt(2), 10);
    // single track → unattenuated
    const solo = buildPreviewSchedule({
      windowDur: 10,
      trackCount: 1,
      windowSlices: [track(0, [{ srcOffset: 0, destTime: 0, dur: 10, speed: 1 }])],
    });
    expect(solo.nodes[0].gain).toBe(1);
  });

  it("(e) speed tau → playbackRate=speed, dur = source dur", () => {
    // A 2× sped slice: reads 10s of source, occupies 5s of output.
    const sped: PreviewInput = {
      windowDur: 5,
      trackCount: 1,
      windowSlices: [track(0, [{ srcOffset: 0, destTime: 0, dur: 10, speed: 2 }])],
    };
    const s = buildPreviewSchedule(sped);
    expect(s.nodes[0].playbackRate).toBe(2);
    expect(s.nodes[0].dur).toBe(10); // source dur
    expect(s.duration).toBe(5); // output span
  });

  it("(f) window straddling a spacer → silence gap (no node), fixed duration", () => {
    // Track 0 plays [0,3) then a spacer to 7 then [7,10). Two slices, gap [3,7).
    const straddle: PreviewInput = {
      windowDur: 10,
      trackCount: 2,
      windowSlices: [
        track(0, [
          { srcOffset: 0, destTime: 0, dur: 3, speed: 1 },
          { srcOffset: 7, destTime: 7, dur: 3, speed: 1 },
        ]),
        track(1, [{ srcOffset: 0, destTime: 0, dur: 10, speed: 1 }]),
      ],
    };
    const s = buildPreviewSchedule(straddle);
    const t0 = s.nodes.filter((n) => n.bufferKey === "seqA:0");
    expect(t0).toHaveLength(2);
    // nothing scheduled inside the gap [3,7)
    expect(t0.some((n) => n.destTime > 3 && n.destTime < 7)).toBe(false);
    // duration stays the full window even though track 0 ends into a spacer
    expect(s.duration).toBe(10);
  });

  it("zero-dur slices are dropped", () => {
    const input: PreviewInput = {
      windowDur: 5,
      trackCount: 1,
      windowSlices: [
        track(0, [
          { srcOffset: 0, destTime: 0, dur: 0, speed: 1 },
          { srcOffset: 0, destTime: 0, dur: 5, speed: 1 },
        ]),
      ],
    };
    const s = buildPreviewSchedule(input);
    expect(s.nodes).toHaveLength(1);
    expect(s.nodes[0].dur).toBe(5);
  });
});
