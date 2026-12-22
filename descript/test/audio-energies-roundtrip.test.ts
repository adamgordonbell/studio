/**
 * encode ↔ decode agreement for Descript's stored `audio.energies`.
 *
 * These two halves were reverse-engineered from Descript's bundle years apart
 * and live in different concern directories: `decodeRms` (lib/resolve-formatted-words.ts)
 * reads what Descript wrote, `encodeRmsToAudioEnergies` (lib/audio/audio-energy.ts)
 * writes what Descript will read. Nothing else forces them to describe the same
 * format, and a silent mismatch would not throw — it would produce plausible
 * energies that lose every dominance comparison, i.e. exactly the bug class this
 * work is chasing. So the contract is pinned here.
 */

import { describe, it, expect, vi } from "vitest";
import {
  encodeRmsToAudioEnergies,
  DESCRIPT_ENERGY_HZ,
  HIGH_RES_HZ,
} from "../lib/audio/audio-energy";
import { decodeRms } from "../lib/resolve-formatted-words";

/** Float RMS at HIGH_RES_HZ; `shape` maps sample index → amplitude in 0..1. */
function ramp(seconds: number, shape: (i: number) => number): Float64Array {
  const a = new Float64Array(seconds * HIGH_RES_HZ);
  for (let i = 0; i < a.length; i++) a[i] = shape(i);
  return a;
}

describe("audio energies: encode → decode", () => {
  it("round-trips a constant level to the Uint16 scale", () => {
    const e = encodeRmsToAudioEnergies(ramp(3, () => 0.5));
    const d = decodeRms(e)!;
    expect(d.hz).toBe(DESCRIPT_ENERGY_HZ);
    expect(d.rms.length).toBe(3 * DESCRIPT_ENERGY_HZ);
    // 0.5 amplitude → half of Descript's 65535 scale.
    for (const v of d.rms) expect(v).toBeCloseTo(32768, -1);
  });

  it("downsamples by MEAN, not max", () => {
    // One loud 10ms sample per 100ms window. Max-pooling would report 65535;
    // the mean is a tenth of that. Descript's Wx averages, so mean is correct —
    // a max-pooled encode reads hot and skews every dominance comparison.
    const e = encodeRmsToAudioEnergies(ramp(1, (i) => (i % 10 === 0 ? 1 : 0)));
    const d = decodeRms(e)!;
    for (const v of d.rms) expect(v).toBeCloseTo(6554, -2);
  });

  it("keeps silence below Descript's silence threshold (65)", () => {
    // Both-tracks-quiet is a tie in the roll-up's loudness pick, and a
    // digital-silence encode that landed at 66 would break that tie arbitrarily.
    const d = decodeRms(encodeRmsToAudioEnergies(ramp(1, () => 0)))!;
    for (const v of d.rms) expect(v).toBeLessThan(65);
  });

  it("clamps a hot source instead of wrapping the Uint16", () => {
    // >1.0 amplitude is possible on a clipped source. Uint16 overflow would
    // wrap a maximally loud word around to near-silence — a dominance inversion.
    const d = decodeRms(encodeRmsToAudioEnergies(ramp(1, () => 2.0)))!;
    for (const v of d.rms) expect(v).toBe(65535);
  });

  it("preserves relative loudness ordering across windows", () => {
    // The only property dominance dedup actually consumes.
    const d = decodeRms(
      encodeRmsToAudioEnergies(ramp(3, (i) => (i < 100 ? 0.2 : i < 200 ? 0.8 : 0.4))),
    )!;
    expect(d.rms[5]).toBeLessThan(d.rms[15]);
    expect(d.rms[15]).toBeGreaterThan(d.rms[25]);
    expect(d.rms[25]).toBeGreaterThan(d.rms[5]);
  });

  it("refuses to upsample rather than inventing samples", () => {
    expect(() => encodeRmsToAudioEnergies(ramp(1, () => 0.5), { srcHz: 5, hz: 10 })).toThrow(
      /no upsampling/,
    );
  });

  it("decodes the same in the browser, which has no Buffer", () => {
    const stored = encodeRmsToAudioEnergies(ramp(3, (i) => (i % 7) / 10));
    const here = decodeRms(stored);
    vi.stubGlobal("Buffer", undefined);
    try {
      expect(decodeRms(stored)).toEqual(here);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
