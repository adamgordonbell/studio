import { asRef, type RefT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import {
  findSilentRegions,
  buildTauMap,
  planEdits,
  snapKeepsToWords,
  renderAudio,
} from "../lib/trim-silence.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { Tau, RenderedAudio, TauEdit, SilentRegion } from "../lib/types.js";
import type { EnergyMap } from "../lib/audio-energy.js";
import type { WordTimingMap } from "../lib/trim-silence.js";

// --- Helpers ---

/** Build a minimal Tau with just the fields the pure functions need. */
function tau(id: string, mediaRefId: string | undefined, offset: number, duration: number, text = "hello\n"): Tau {
  return {
    id,
    text: { string: text, attributes: [] },
    audioSegment: { mediaRefId, offset, duration },
  } as unknown as Tau;
}

function audio(samples: number[], sampleRate = 10): RenderedAudio {
  return { samples: new Float64Array(samples), sampleRate, duration: samples.length / sampleRate };
}

/**
 * Test-only structural edit applier. The production path uses
 * trimEditsToStoreEdits → store applyEdits → carveText instead.
 * Edits must be sorted by tauIndex descending.
 */
function applyEdits(taus: Tau[], edits: TauEdit[]): Tau[] {
  const result = [...taus];

  for (const edit of edits) {
    if (edit.type === "remove") {
      result.splice(edit.tauIndex, 1);
    } else if (edit.type === "shrink") {
      const t = result[edit.tauIndex];
      result[edit.tauIndex] = {
        ...t,
        text: { ...t.text },
        audioSegment: {
          ...t.audioSegment,
          offset: asRef(edit.newOffset),
          duration: edit.newDuration,
        },
      };
    } else if (edit.type === "split") {
      const t = result[edit.tauIndex];
      const newTaus: Tau[] = [];
      let usedOrigId = false;
      for (const k of edit.keeps) {
        const newTau = makeTau({
          text: t.text.string,
          mediaRefId: t.audioSegment?.mediaRefId,
          offset: k.offset,
          duration: k.duration,
          gain: t.audioSegment?.gain,
          speed: t.audioSegment?.speed,
          suppressAutoMerge: true,
          effects: t.audioSegment?.effects,
        });
        if (!usedOrigId) {
          newTau.id = t.id;
          usedOrigId = true;
        }
        newTaus.push(newTau);
      }
      if (newTaus.length > 0) {
        result.splice(edit.tauIndex, 1, ...newTaus);
      }
    }
  }

  return result;
}

// --- findSilentRegions ---

describe("findSilentRegions", () => {
  it("returns empty for fully loud audio", () => {
    // 20 samples at sampleRate=10 → 2s, all loud
    const a = audio(Array(20).fill(0.5), 10);
    expect(findSilentRegions(a, 0.01, 0.5)).toEqual([]);
  });

  it("finds a single silent region in the middle", () => {
    // 5 loud + 10 silent + 5 loud at sr=10 → silence from 0.5s to 1.5s (1s)
    const samples = [...Array(5).fill(0.5), ...Array(10).fill(0.0), ...Array(5).fill(0.5)];
    const a = audio(samples, 10);
    const regions = findSilentRegions(a, 0.01, 0.5);
    expect(regions).toHaveLength(1);
    expect(regions[0].start).toBe(0.5);
    expect(regions[0].end).toBe(1.5);
    expect(regions[0].duration).toBe(1.0);
  });

  it("finds silence at start and end", () => {
    // 10 silent + 5 loud + 10 silent at sr=10
    const samples = [...Array(10).fill(0.0), ...Array(5).fill(0.5), ...Array(10).fill(0.0)];
    const a = audio(samples, 10);
    const regions = findSilentRegions(a, 0.01, 0.5);
    expect(regions).toHaveLength(2);
    expect(regions[0].start).toBe(0);
    expect(regions[0].end).toBe(1.0);
    expect(regions[1].start).toBe(1.5);
    expect(regions[1].end).toBe(2.5);
  });

  it("filters out silence shorter than minDuration", () => {
    // 5 loud + 4 silent (0.4s) + 5 loud at sr=10
    const samples = [...Array(5).fill(0.5), ...Array(4).fill(0.0), ...Array(5).fill(0.5)];
    const a = audio(samples, 10);
    const regions = findSilentRegions(a, 0.01, 0.5);
    expect(regions).toEqual([]);
  });

  it("respects custom threshold", () => {
    // Values of 0.05 — silent with threshold 0.1, loud with threshold 0.01
    const samples = [...Array(5).fill(0.5), ...Array(10).fill(0.05), ...Array(5).fill(0.5)];
    const a = audio(samples, 10);
    // High threshold → detected as silent
    expect(findSilentRegions(a, 0.1, 0.5)).toHaveLength(1);
    // Low threshold → not silent
    expect(findSilentRegions(a, 0.01, 0.5)).toEqual([]);
  });

  it("detects silence at the very end of audio", () => {
    // 5 loud + 10 silent at sr=10 → silence from 0.5 to 1.5
    const samples = [...Array(5).fill(0.5), ...Array(10).fill(0.0)];
    const a = audio(samples, 10);
    const regions = findSilentRegions(a, 0.01, 0.5);
    expect(regions).toHaveLength(1);
    expect(regions[0].start).toBe(0.5);
    expect(regions[0].end).toBe(1.5);
  });
});

// --- buildTauMap ---

describe("buildTauMap", () => {
  it("maps all samples to index 0 for a single tau", () => {
    const taus = [tau("t1", "ref1", 0, 1.0)]; // 1s → 10 samples at sr=10
    const map = buildTauMap(taus, 10);
    expect(map.tauIndex.length).toBe(10);
    for (const idx of map.tauIndex) {
      expect(idx).toBe(0);
    }
  });

  it("splits samples at duration boundary for two taus", () => {
    const taus = [
      tau("t1", "ref1", 0, 0.5), // 5 samples
      tau("t2", "ref1", 0, 0.5), // 5 samples
    ];
    const map = buildTauMap(taus, 10);
    expect(map.tauIndex.length).toBe(10);
    for (let i = 0; i < 5; i++) expect(map.tauIndex[i]).toBe(0);
    for (let i = 5; i < 10; i++) expect(map.tauIndex[i]).toBe(1);
  });

  it("has no gaps or overlaps — every sample assigned exactly once", () => {
    const taus = [tau("t1", "ref1", 0, 0.3), tau("t2", "ref1", 0, 0.4), tau("t3", "ref1", 0, 0.3)];
    const map = buildTauMap(taus, 10);
    // Total 1.0s → 10 samples
    expect(map.tauIndex.length).toBe(10);
    // Each sample should be assigned to exactly one tau (0, 1, or 2)
    const counts = [0, 0, 0];
    for (const idx of map.tauIndex) {
      counts[idx]++;
    }
    expect(counts[0] + counts[1] + counts[2]).toBe(10);
    expect(counts.every((c) => c > 0)).toBe(true);
  });
});

// --- planEdits ---

describe("planEdits", () => {
  // Helper: build full context for planEdits from taus and silent regions
  function plan(taus: Tau[], regions: SilentRegion[], wordTimingMap?: WordTimingMap, frontPad = 0, backPad = 0) {
    const energyMap: EnergyMap = new Map();
    const a = renderAudio(taus, energyMap); // all zeros — doesn't matter for planEdits
    const mapping = buildTauMap(taus, a.sampleRate);
    return planEdits(regions, mapping, a, wordTimingMap ?? new Map(), frontPad, backPad);
  }

  it("removes tau when silence spans entire tau", () => {
    // One tau: 0-1s, silence covers all of it
    const taus_ = [tau("t1", "ref1", 0, 1.0)];
    const regions: SilentRegion[] = [{ start: 0, end: 1.0, duration: 1.0 }];
    const edits = plan(taus_, regions);
    expect(edits).toHaveLength(1);
    expect(edits[0].type).toBe("remove");
  });

  it("shrinks tau when silence is at the end", () => {
    // One tau: 0-2s, silence from 1.0-2.0 → keep 0-1.0
    const taus_ = [tau("t1", "ref1", 0, 2.0)];
    const regions: SilentRegion[] = [{ start: 1.0, end: 2.0, duration: 1.0 }];
    const edits = plan(taus_, regions);
    expect(edits).toHaveLength(1);
    expect(edits[0].type).toBe("shrink");
    if (edits[0].type === "shrink") {
      expect(edits[0].newOffset).toBe(0);
      expect(edits[0].newDuration).toBe(1.0);
    }
  });

  it("splits tau when silence is in the middle", () => {
    // One tau: 0-3s, silence from 1.0-2.0 → keep [0-1.0] and [2.0-3.0]
    const taus_ = [tau("t1", "ref1", 0, 3.0)];
    const regions: SilentRegion[] = [{ start: 1.0, end: 2.0, duration: 1.0 }];
    const edits = plan(taus_, regions);
    expect(edits).toHaveLength(1);
    expect(edits[0].type).toBe("split");
    if (edits[0].type === "split") {
      expect(edits[0].keeps).toHaveLength(2);
      expect(edits[0].keeps[0].offset).toBe(0);
      expect(edits[0].keeps[0].duration).toBe(1.0);
      expect(edits[0].keeps[1].offset).toBe(2.0);
      expect(edits[0].keeps[1].duration).toBe(1.0);
    }
  });

  it("produces no edit when pad consumes entire region", () => {
    const taus_ = [tau("t1", "ref1", 0, 2.0)];
    // Silence from 0.8-1.2 (0.4s), frontPad=0.3 backPad=0.3 → cutStart=1.1 cutEnd=0.9 → skipped
    const regions: SilentRegion[] = [{ start: 0.8, end: 1.2, duration: 0.4 }];
    const edits = plan(taus_, regions, undefined, 0.3, 0.3);
    expect(edits).toHaveLength(0);
  });

  it("on a sped clip a cut is as long as it is heard, and one too short to hear is not made", () => {
    const sped = tau("t1", "ref1", 0, 8);
    sped.audioSegment!.speed = 2; // plays 4 s
    const cut = (start: number, end: number) => plan([sped], [{ start, end, duration: end - start }]);
    expect(cut(1, 2)).toEqual([{ type: "split", tauIndex: 0, keeps: [{ offset: 0, duration: 2 }, { offset: 4, duration: 4 }] }]);
    expect(cut(1, 1.2)).toEqual([]);
  });

  it("sorts edits by tauIndex descending", () => {
    const taus_ = [tau("t1", "ref1", 0, 1.0), tau("t2", "ref1", 0, 1.0), tau("t3", "ref1", 0, 1.0)];
    // Silence covering each tau
    const regions: SilentRegion[] = [
      { start: 0, end: 1.0, duration: 1.0 },
      { start: 1.0, end: 2.0, duration: 1.0 },
      { start: 2.0, end: 3.0, duration: 1.0 },
    ];
    const edits = plan(taus_, regions);
    for (let i = 1; i < edits.length; i++) {
      expect(edits[i - 1].tauIndex).toBeGreaterThan(edits[i].tauIndex);
    }
  });
});

// --- applyEdits ---

describe("applyEdits", () => {
  it("remove edit deletes tau from array", () => {
    const taus_ = [tau("t1", "ref1", 0, 1.0), tau("t2", "ref1", 1, 1.0)];
    const edits: TauEdit[] = [{ type: "remove", tauIndex: 1 }];
    const result = applyEdits(taus_, edits);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("t1");
  });

  it("shrink edit updates offset and duration", () => {
    const taus_ = [tau("t1", "ref1", 0, 2.0)];
    const edits: TauEdit[] = [{ type: "shrink", tauIndex: 0, newOffset: asRef(0.5), newDuration: 1.0 }];
    const result = applyEdits(taus_, edits);
    expect(result).toHaveLength(1);
    expect(result[0].audioSegment!.offset).toBe(0.5);
    expect(result[0].audioSegment!.duration).toBe(1.0);
  });

  it("split edit replaces tau with multiple taus preserving mediaRefId", () => {
    const taus_ = [tau("t1", "ref1", 0, 3.0, "hello world\n")];
    const edits: TauEdit[] = [
      {
        type: "split",
        tauIndex: 0,
        keeps: [
          { offset: asRef(0), duration: 1.0 },
          { offset: asRef(2.0), duration: 1.0 },
        ],
      },
    ];
    const result = applyEdits(taus_, edits);
    expect(result).toHaveLength(2);
    expect(result[0].audioSegment!.mediaRefId).toBe("ref1");
    expect(result[1].audioSegment!.mediaRefId).toBe("ref1");
    expect(result[0].audioSegment!.offset).toBe(0);
    expect(result[0].audioSegment!.duration).toBe(1.0);
    expect(result[1].audioSegment!.offset).toBe(2.0);
    expect(result[1].audioSegment!.duration).toBe(1.0);
  });

  it("first split fragment preserves original tau.id", () => {
    const taus_ = [tau("original-id", "ref1", 0, 3.0, "hello world\n")];
    const edits: TauEdit[] = [
      {
        type: "split",
        tauIndex: 0,
        keeps: [
          { offset: asRef(0), duration: 1.0 },
          { offset: asRef(2.0), duration: 1.0 },
        ],
      },
    ];
    const result = applyEdits(taus_, edits);
    expect(result[0].id).toBe("original-id");
    expect(result[1].id).not.toBe("original-id");
  });

  it("applies multiple edits in reverse order without index corruption", () => {
    const taus_ = [tau("t1", "ref1", 0, 1.0), tau("t2", "ref1", 1, 1.0), tau("t3", "ref1", 2, 1.0)];
    // Remove t3 (index 2) and t1 (index 0) — sorted descending
    const edits: TauEdit[] = [
      { type: "remove", tauIndex: 2 },
      { type: "remove", tauIndex: 0 },
    ];
    const result = applyEdits(taus_, edits);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("t2");
  });
});

// --- snapKeepsToWords ---

describe("snapKeepsToWords", () => {
  const words = [
    { startTime: asRef(0.0), endTime: asRef(0.3), word: "hello" },
    { startTime: asRef(0.4), endTime: asRef(0.7), word: "world" },
    { startTime: asRef(0.8), endTime: asRef(1.1), word: "foo" },
  ];

  it("snaps start earlier when word straddles keep start", () => {
    // Keep starts at 0.5 — inside "world" (0.4-0.7)
    const keeps: { offset: RefT; duration: number }[] = [{ offset: asRef(0.5), duration: 0.6 }];
    const result = snapKeepsToWords(keeps, words);
    expect(result[0].offset).toBe(0.4); // snapped to word start
    expect(result[0].duration).toBeCloseTo(0.7); // 0.4 to 1.1
  });

  it("snaps end later when word straddles keep end", () => {
    // Keep: 0.0-0.5 → end at 0.5 straddles "world" (0.4-0.7)
    const keeps: { offset: RefT; duration: number }[] = [{ offset: asRef(0.0), duration: 0.5 }];
    const result = snapKeepsToWords(keeps, words);
    expect(result[0].offset).toBe(0.0);
    // end snapped from 0.5 to 0.7
    expect(result[0].duration).toBeCloseTo(0.7);
  });

  it("keeps unchanged when no words straddle boundaries", () => {
    // Keep: 0.4-0.7 — exactly matches "world"
    const keeps: { offset: RefT; duration: number }[] = [{ offset: asRef(0.4), duration: 0.3 }];
    const result = snapKeepsToWords(keeps, words);
    expect(result[0].offset).toBe(0.4);
    expect(result[0].duration).toBeCloseTo(0.3);
  });

  it("returns keeps unchanged with empty alignment", () => {
    const keeps: { offset: RefT; duration: number }[] = [{ offset: asRef(0.5), duration: 0.5 }];
    expect(snapKeepsToWords(keeps, [])).toEqual(keeps);
    expect(snapKeepsToWords(keeps, undefined)).toEqual(keeps);
  });

  // Regression: a silence pass must only SHORTEN source coverage, never
  // duplicate it. Two keeps split from one tau around a word straddling the cut
  // used to both snap onto that word (end-forward + start-backward), replaying
  // it — the stuttered boundary word ("operationalized operationalized") that
  // inflated ep122's pre-edit comp by ~52s across 42 seams.
  it("does not duplicate a word straddling the cut between two keeps", () => {
    // Tau [0,2.2] split at a short 'silence' [1.0,1.2]; word [0.9,1.3] straddles both.
    const keeps: { offset: RefT; duration: number }[] = [
      { offset: asRef(0.0), duration: 1.0 },
      { offset: asRef(1.2), duration: 1.0 },
    ];
    const straddle = [{ startTime: asRef(0.9), endTime: asRef(1.3), word: "operationalized" }];
    const result = snapKeepsToWords(keeps, straddle, asRef(0.0), asRef(2.2));
    const aEnd = result[0].offset + result[0].duration;
    const bStart = result[1].offset;
    expect(aEnd).toBeLessThanOrEqual(bStart); // no source overlap
    // The straddling word lands wholly in the earlier keep, exactly once.
    expect(aEnd).toBeCloseTo(1.3);
    expect(bStart).toBeCloseTo(1.3);
  });

  it("keeps never overlap in source, even across many split seams", () => {
    // Dense keeps with words straddling every seam — output must stay ordered
    // and non-overlapping.
    const keeps: { offset: RefT; duration: number }[] = [
      { offset: asRef(0.0), duration: 0.5 },
      { offset: asRef(0.6), duration: 0.5 },
      { offset: asRef(1.2), duration: 0.5 },
    ];
    const straddling = [
      { startTime: asRef(0.45), endTime: asRef(0.65), word: "a" },
      { startTime: asRef(1.05), endTime: asRef(1.25), word: "b" },
    ];
    const result = snapKeepsToWords(keeps, straddling, asRef(0.0), asRef(1.7));
    for (let i = 1; i < result.length; i++) {
      const prevEnd = result[i - 1].offset + result[i - 1].duration;
      expect(result[i].offset).toBeGreaterThanOrEqual(prevEnd - 1e-9);
      expect(result[i].duration).toBeGreaterThanOrEqual(0);
    }
  });

  it("leaves a genuine multi-word gap between keeps untouched", () => {
    // Real silence between well-separated words — no straddle, no clamp: the
    // fix must not alter the normal case.
    const keeps: { offset: RefT; duration: number }[] = [
      { offset: asRef(0.0), duration: 0.3 }, // "hello"
      { offset: asRef(0.8), duration: 0.3 }, // "foo", after a real gap
    ];
    const result = snapKeepsToWords(keeps, words, asRef(0.0), asRef(1.1));
    expect(result[0].offset).toBeCloseTo(0.0);
    expect(result[0].duration).toBeCloseTo(0.3);
    expect(result[1].offset).toBeCloseTo(0.8);
    expect(result[1].duration).toBeCloseTo(0.3);
  });
});

// --- renderAudio ---

describe("renderAudio", () => {
  it("copies samples from energy source for a single tau", () => {
    const taus_ = [tau("t1", "ref1", 0, 0.5)]; // 0.5s → 5 samples at 10hz
    const energyMap: EnergyMap = new Map([
      ["ref1", { rms: new Float64Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]), hz: 10 }],
    ]);
    const result = renderAudio(taus_, energyMap);
    expect(result.sampleRate).toBe(10);
    expect(result.duration).toBe(0.5);
    expect(result.samples.length).toBe(5);
    expect(result.samples[0]).toBe(0.1);
    expect(result.samples[4]).toBe(0.5);
  });

  it("fills zeros for tau without mediaRefId", () => {
    const taus_ = [tau("t1", undefined, 0, 0.3)];
    const energyMap: EnergyMap = new Map();
    const result = renderAudio(taus_, energyMap);
    expect(result.samples.length).toBe(3);
    for (const sample of result.samples) {
      expect(sample).toBe(0);
    }
  });

  it("fills zeros for missing energy mediaRefId", () => {
    const taus_ = [tau("t1", "missing-ref", 0, 0.3)];
    const energyMap: EnergyMap = new Map([["other-ref", { rms: new Float64Array([0.5, 0.5, 0.5]), hz: 10 }]]);
    const result = renderAudio(taus_, energyMap);
    for (const sample of result.samples) {
      expect(sample).toBe(0);
    }
  });

  it("stitches multiple taus continuously", () => {
    const taus_ = [
      tau("t1", "ref1", 0, 0.3), // 3 samples from ref1[0..2]
      tau("t2", "ref1", 0.5, 0.2), // 2 samples from ref1[5..6]
    ];
    const energyMap: EnergyMap = new Map([
      ["ref1", { rms: new Float64Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]), hz: 10 }],
    ]);
    const result = renderAudio(taus_, energyMap);
    expect(result.samples.length).toBe(5);
    expect(result.duration).toBe(0.5);
    // First tau: ref1 offset 0 → samples [0.1, 0.2, 0.3]
    expect(result.samples[0]).toBe(0.1);
    expect(result.samples[1]).toBe(0.2);
    expect(result.samples[2]).toBe(0.3);
    // Second tau: ref1 offset 0.5 → srcStart = floor(0.5*10) = 5 → [0.6, 0.7]
    expect(result.samples[3]).toBe(0.6);
    expect(result.samples[4]).toBe(0.7);
  });
});

// --- planEdits: a pause across a clip boundary ---

describe("planEdits: pads stay on the clip they adjoin", () => {
  // Draft7 0:17: clip A ends "…I know." plus a pause, the build cut "Sorry. Which…", clip B
  // starts just before "I mean". Heard as one silence; the back pad used to reach back across
  // the A|B boundary and leave A's last ~0.1 s as a clip with no words.
  const HZ = 100;
  function plan(taus: Tau[], regions: SilentRegion[], words: [number, number][]) {
    const energyMap: EnergyMap = new Map([["ref1", { rms: new Float64Array(20 * HZ), hz: HZ }]]);
    const a = renderAudio(taus, energyMap);
    const wtm: WordTimingMap = new Map([["ref1", words.map(([startTime, endTime]) => ({ startTime: asRef(startTime), endTime: asRef(endTime) }))]]);
    return planEdits(regions, buildTauMap(taus, a.sampleRate), a, wtm, 0.35, 0.15);
  }
  const region = (start: number, end: number): SilentRegion => ({ start, end, duration: end - start });
  /** Output seconds of the region a plan keeps, per clip (clip index → kept seconds). */
  const keptIn = (taus: Tau[], edits: TauEdit[], ti: number, s0: number, s1: number) => {
    const e = edits.find((x) => x.tauIndex === ti);
    const as = taus[ti].audioSegment!;
    const keeps = !e ? [{ offset: as.offset, duration: as.duration }] : e.type === "remove" ? [] : e.type === "shrink" ? [{ offset: e.newOffset, duration: e.newDuration }] : e.keeps;
    return keeps.reduce((s, k) => s + Math.max(0, Math.min(k.offset + k.duration, s1) - Math.max(k.offset, s0)), 0);
  };

  it("a back pad that would cross into the clip before is kept on the next clip, the rest added in front", () => {
    // A: src 0–5 (word ends 3.0), B: src 10–13 (word starts 10.05). "Sorry" (5.05–6) was cut.
    const taus_ = [tau("a", "ref1", 0, 5), tau("b", "ref1", 10, 3)];
    const edits = plan(taus_, [region(3.0, 5.05)], [[0, 3.0], [5.05, 6], [10.05, 12]]);
    // A shrinks to its words plus 0.45 s; nothing of A after the cut; B is untouched
    expect(edits).toEqual([{ type: "shrink", tauIndex: 0, newOffset: 0, newDuration: expect.closeTo(3.45, 6) }]);
    // the pause heard is still front + back pad: 0.45 s on A, B's own 0.05 s lead-in
    expect(keptIn(taus_, edits, 0, 3.0, 5) + keptIn(taus_, edits, 1, 10, 10.05)).toBeCloseTo(0.5, 6);
  });

  it("a front pad that would cross into the next clip is kept on the clip before, the rest added behind", () => {
    // A: src 0–3.1 (word ends 3.0), B: src 10–14 (word starts 11.5); a cut word ends at 9.95.
    const taus_ = [tau("a", "ref1", 0, 3.1), tau("b", "ref1", 10, 4)];
    const edits = plan(taus_, [region(3.0, 4.6)], [[0, 3.0], [9.5, 9.95], [11.5, 14]]);
    // A keeps its 0.1 s tail; B loses its front up to 0.4 s before its word — no piece of B before the cut
    expect(edits).toEqual([{ type: "shrink", tauIndex: 1, newOffset: expect.closeTo(11.1, 6), newDuration: expect.closeTo(2.9, 6) }]);
    expect(keptIn(taus_, edits, 0, 3.0, 3.1) + keptIn(taus_, edits, 1, 10, 11.5)).toBeCloseTo(0.5, 6);
  });

  it("a boundary less than a sample past the region's end counts as its end", () => {
    // the region (whole samples) stops 2 ms short of B's start: A's tail is silent to its end
    const taus_ = [tau("a", "ref1", 0, 5.002), tau("b", "ref1", 10, 3)];
    const edits = plan(taus_, [region(3.0, 5.0)], [[0, 3.0], [10.0, 12]]);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ type: "shrink", tauIndex: 0, newOffset: 0 });
    expect((edits[0] as { newDuration: number }).newDuration).toBeCloseTo(3.502, 6);
  });

  it("cuts as before when the boundary falls inside the cut", () => {
    // 2 s of A's tail + 2 s of B's lead-in: the middle cut [3.35, 6.85] spans the boundary at 5
    const taus_ = [tau("a", "ref1", 0, 5), tau("b", "ref1", 10, 5)];
    const edits = plan(taus_, [region(3.0, 7.0)], [[0, 3.0], [12, 15]]);
    expect(edits).toEqual([
      { type: "shrink", tauIndex: 1, newOffset: expect.closeTo(11.85, 6), newDuration: expect.closeTo(3.15, 6) },
      { type: "shrink", tauIndex: 0, newOffset: 0, newDuration: expect.closeTo(3.35, 6) },
    ]);
  });

  it("cuts the middle of a silence inside one clip exactly as before", () => {
    const taus_ = [tau("a", "ref1", 0, 10)];
    const edits = plan(taus_, [region(3.0, 6.0)], [[0, 3.0], [6.0, 10]]);
    expect(edits).toEqual([{ type: "split", tauIndex: 0, keeps: [{ offset: 0, duration: expect.closeTo(3.35, 6) }, { offset: expect.closeTo(5.85, 6), duration: expect.closeTo(4.15, 6) }] }]);
  });
});
