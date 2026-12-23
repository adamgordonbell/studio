/**
 * silence-clock-equivalence.test.ts — the two gates for the coordinate-clock
 * migration of trim-silence / speed-silence.
 *
 * Gate 1 (equivalence): at speed=1 the old inline math was correct, so the
 * migration must be byte-identical there. These fixtures pin the exact
 * pre-migration output of the full detect→plan pipeline.
 *
 * Gate 2 (divergence): a speed=2 input tau pins the CLOCK's output as correct.
 * The pre-migration code dropped the /speed factor (rendered the timeline in
 * source seconds and remapped without *speed) — the diff here IS the bug fix.
 */

import { describe, it, expect } from "vitest";
import { renderAudio, buildTauMap, findSilentRegions } from "../lib/audio/render.js";
import { planEdits } from "../lib/audio/trim-silence.js";
import { planSpeedEdits } from "../lib/audio/speed-silence.js";
import type { Tau, RenderedAudio, TauMapping, SilentRegion } from "../lib/types.js";
import type { EnergyMap } from "../lib/audio/audio-energy.js";

// --- Helpers ---

function tau(id: string, mediaRefId: string | undefined, offset: number, duration: number, speed?: number): Tau {
  return {
    id,
    text: { string: "hello\n", attributes: [] },
    audioSegment: { mediaRefId, offset, duration, ...(speed !== undefined ? { speed } : {}) },
  } as unknown as Tau;
}

/** rms envelope from [count, value] runs, at 10hz. */
function rms(...runs: [number, number][]): { rms: Float64Array; hz: number } {
  const samples: number[] = [];
  for (const [count, value] of runs) samples.push(...Array(count).fill(value));
  return { rms: new Float64Array(samples), hz: 10 };
}

function pipeline(taus: Tau[], energyMap: EnergyMap, minSilence = 0.5) {
  const audio: RenderedAudio = renderAudio(taus, energyMap);
  const mapping: TauMapping = buildTauMap(taus, audio.sampleRate);
  const regions: SilentRegion[] = findSilentRegions(audio, 0.01, minSilence);
  return { audio, mapping, regions };
}

// --- Gate 1: speed=1 equivalence (pre-migration output, pinned exactly) ---

describe("clock equivalence at speed=1 (gate 1 — must never change)", () => {
  it("trim: split in the middle of a tau; spacer silence skipped", () => {
    // ref A: loud 0-1s, silent 1-3s, loud 3-5s, silent 5-8s (source time)
    const energyMap: EnergyMap = new Map([["A", rms([10, 0.5], [20, 0], [20, 0.5], [30, 0])]]);
    const taus = [
      tau("t1", "A", 0, 5.0), // rendered 0-5: loud 0-1, silent 1-3, loud 3-5
      tau("sp", undefined, 0, 1.0), // spacer: rendered 5-6, zeros
      tau("t2", "A", 3.0, 2.0), // rendered 6-8: loud (source 3-5)
    ];
    const { audio, mapping, regions } = pipeline(taus, energyMap);

    expect(audio.duration).toBe(8.0);
    expect(regions).toEqual([
      { start: 1.0, end: 3.0, duration: 2.0 },
      { start: 5.0, end: 6.0, duration: 1.0 },
    ]);

    const edits = planEdits(regions, mapping, audio, new Map(), 0.2, 0.1);
    // Region 1 → cut 1.2-2.9 inside t1 → split. Region 2 lands on the spacer → skipped.
    expect(edits).toEqual([
      {
        type: "split",
        tauIndex: 0,
        keeps: [
          { offset: 0, duration: 1.2 },
          { offset: 2.9, duration: 2.1 },
        ],
      },
    ]);
  });

  it("trim: silence spanning a whole tau → remove", () => {
    // ref B: silent 0-2s, loud 2-4s
    const energyMap: EnergyMap = new Map([["B", rms([20, 0], [20, 0.5])]]);
    const taus = [
      tau("t1", "B", 0, 1.5), // all silent, rendered 0-1.5
      tau("t2", "B", 2.0, 2.0), // loud, rendered 1.5-3.5
    ];
    const { audio, mapping, regions } = pipeline(taus, energyMap);
    expect(regions).toEqual([{ start: 0, end: 1.5, duration: 1.5 }]);

    const edits = planEdits(regions, mapping, audio, new Map(), 0, 0);
    expect(edits).toEqual([{ type: "remove", tauIndex: 0 }]);
  });

  it("trim: silence at the end of a tau → shrink", () => {
    // ref C: (source) 0-1 unused, 1-3 loud, 3-4 silent
    const energyMap: EnergyMap = new Map([["C", rms([10, 0.5], [20, 0.5], [10, 0])]]);
    const taus = [tau("t1", "C", 1.0, 3.0)]; // rendered 0-3: loud 0-2, silent 2-3
    const { audio, mapping, regions } = pipeline(taus, energyMap);
    expect(regions).toEqual([{ start: 2.0, end: 3.0, duration: 1.0 }]);

    const edits = planEdits(regions, mapping, audio, new Map(), 0.2, 0);
    expect(edits).toEqual([{ type: "shrink", tauIndex: 0, newOffset: 1.0, newDuration: 2.2 }]);
  });

  it("speed: silent middle sped up, audible ends stay at 1x; spacer skipped", () => {
    const energyMap: EnergyMap = new Map([["A", rms([10, 0.5], [20, 0], [20, 0.5], [30, 0])]]);
    const taus = [tau("t1", "A", 0, 5.0), tau("sp", undefined, 0, 1.0), tau("t2", "A", 3.0, 2.0)];
    const { audio, mapping, regions } = pipeline(taus, energyMap);

    const edits = planSpeedEdits(regions, mapping, audio, 2, 0.2);
    expect(edits).toEqual([
      {
        tauIndex: 0,
        segments: [
          { offset: 0, duration: 1.2, speed: 1 },
          { offset: 1.2, duration: 2.8 - 1.2, speed: 2 },
          { offset: 2.8, duration: 2.2, speed: 1 },
        ],
      },
    ]);
  });

  it("speed: a struck or muted clip is left alone", () => {
    const energyMap: EnergyMap = new Map([["A", rms([10, 0.5], [20, 0], [20, 0.5])]]);
    const plan = (t: Tau) => { const { audio, mapping, regions } = pipeline([t], energyMap); return planSpeedEdits(regions, mapping, audio, 2, 0.2); };
    const muted = tau("t1", "A", 0, 5.0);
    muted.audioSegment!.gain = 0;
    expect(plan(tau("t1", "A", 0, 5.0))).toHaveLength(1);
    expect(plan({ ...tau("t1", "A", 0, 5.0), isBlocked: true })).toEqual([]);
    expect(plan(muted)).toEqual([]);
  });
});

// --- Gate 2: speed=2 divergence (the clock's output pinned as correct) ---

describe("clock divergence at speed≠1 (gate 2 — the bug fix)", () => {
  // ref D: (source) loud 0-1s, silent 1-3s, loud 3-4s.
  // One tau at speed=2 → rendered duration 2.0s; on the OUTPUT clock the
  // silence plays at 0.5-1.5s.
  const energyMap: EnergyMap = new Map([["D", rms([10, 0.5], [20, 0], [10, 0.5])]]);
  const taus = [tau("t1", "D", 0, 4.0, 2)];

  it("render: a speed=2 tau occupies duration/speed on the output clock", () => {
    const { audio, regions } = pipeline(taus, energyMap);
    expect(audio.duration).toBe(2.0);
    expect(audio.samples.length).toBe(20);
    expect(regions).toEqual([{ start: 0.5, end: 1.5, duration: 1.0 }]);
  });

  it("trim: cuts remap output→source with the *speed factor", () => {
    const { audio, mapping, regions } = pipeline(taus, energyMap);
    const edits = planEdits(regions, mapping, audio, new Map(), 0.2, 0.1);
    // cut = 0.7-1.4 on the output clock → source 1.4-2.8
    expect(edits).toEqual([
      {
        type: "split",
        tauIndex: 0,
        keeps: [
          { offset: 0, duration: 1.4 },
          { offset: 2.8, duration: 4.0 - 2.8 },
        ],
      },
    ]);
  });

  it("speed: audible segments preserve the tau's existing speed", () => {
    const { audio, mapping, regions } = pipeline(taus, energyMap);
    const edits = planSpeedEdits(regions, mapping, audio, 3, 0.2);
    // cut = 0.7-1.3 on the output clock → source 1.4-2.6
    expect(edits).toEqual([
      {
        tauIndex: 0,
        segments: [
          { offset: 0, duration: 1.4, speed: 2 },
          { offset: 1.4, duration: 2.6 - 1.4, speed: 3 },
          { offset: 2.6, duration: 4.0 - 2.6, speed: 2 },
        ],
      },
    ]);
  });

  it("buildTauMap: sample→tau boundary respects duration/speed", () => {
    const mixed = [tau("t1", "E", 0, 4.0, 2), tau("t2", "E", 0, 1.0)];
    const energy: EnergyMap = new Map([["E", rms([50, 0.5])]]);
    const audio = renderAudio(mixed, energy);
    const map = buildTauMap(mixed, audio.sampleRate);
    expect(map.tauIndex.length).toBe(30); // 4/2 + 1 = 3s → 30 samples
    expect(map.tauIndex[19]).toBe(0);
    expect(map.tauIndex[20]).toBe(1);
  });

  it("speed: re-running at the same silentSpeed on already-sped silence is a no-op", () => {
    // rendered: loud 0-1 (G at 1x), silent 1-2 (F source 1-3 at 2x), loud 2-3
    const energy: EnergyMap = new Map([
      ["G", rms([10, 0.5])],
      ["F", rms([10, 0.5], [20, 0], [10, 0.5])],
    ]);
    const rerun = [tau("g1", "G", 0, 1.0), tau("f1", "F", 1.0, 2.0, 2), tau("g2", "G", 0, 1.0)];
    const { audio, mapping, regions } = pipeline(rerun, energy);
    expect(regions).toEqual([{ start: 1.0, end: 2.0, duration: 1.0 }]);

    const edits = planSpeedEdits(regions, mapping, audio, 2, 0.1);
    expect(edits).toEqual([]); // every segment would keep speed 2 → churn, skipped
  });
});
