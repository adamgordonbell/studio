import { describe, it, expect } from "vitest";
import {
  spectroFromArray, cellToDb, fft,
  SPECTRO_MAX_TIME_BINS, SPECTRO_MAX_BANDS, SPECTRO_LIMIT, SPECTRO_DRANGE,
} from "../lib/audio/spectro.js";

const SR = 16000;

function sine(freq: number, secs: number, amp = 1, sr = SR): Float32Array {
  const n = Math.round(secs * sr);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return x;
}

/** Band index whose log-spaced centre is nearest `freq`, for a given band count. */
function bandOf(freq: number, bands: number, sr = SR): number {
  const lo = Math.log(40), hi = Math.log(sr / 2);
  return Math.round(((Math.log(freq) - lo) / (hi - lo)) * bands);
}

describe("fft", () => {
  it("round-trips a known spectrum: a pure bin gives a single peak", () => {
    const N = 64, bin = 5;
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = Math.cos((2 * Math.PI * bin * i) / N);
    fft(re, im);
    const mag = Array.from({ length: N / 2 + 1 }, (_, k) => Math.hypot(re[k], im[k]));
    const peak = mag.indexOf(Math.max(...mag));
    expect(peak).toBe(bin);
    // energy is concentrated, not smeared
    expect(mag[bin]).toBeGreaterThan(10 * mag[bin + 2]);
  });
});

describe("spectroFromArray", () => {
  it("puts a tone's energy in the band containing it", () => {
    const bands = 64;
    const cells = spectroFromArray(sine(1000, 0.5, 0.5), SR, 64, bands);
    const target = bandOf(1000, bands);
    // mid-tile column, away from the zero-padded edges
    const row = 32 * bands;
    const at = cells[row + target];
    const far = cells[row + bandOf(150, bands)];
    expect(at).toBeGreaterThan(200);
    expect(at).toBeGreaterThan(far + 50);
  });

  it("reads a full-scale sine near the top of the dB range", () => {
    const bands = 64;
    const cells = spectroFromArray(sine(1000, 0.5, 1.0), SR, 64, bands);
    const db = cellToDb(cells[32 * bands + bandOf(1000, bands)]);
    // a full-scale sine is -3 dBFS RMS; the byte range tops out at SPECTRO_LIMIT
    expect(db).toBeGreaterThan(SPECTRO_LIMIT - 12);
  });

  it("floors digital silence instead of returning -Infinity", () => {
    const cells = spectroFromArray(new Float32Array(8000), SR, 32, 32);
    expect(cells.every((v) => v === 0)).toBe(true);
  });

  it("scales with amplitude: -20 dB of gain moves cells down ~20 dB", () => {
    const bands = 64, target = bandOf(1000, bands);
    const loud = spectroFromArray(sine(1000, 0.5, 0.5), SR, 64, bands);
    const quiet = spectroFromArray(sine(1000, 0.5, 0.05), SR, 64, bands);
    const d = cellToDb(loud[32 * bands + target]) - cellToDb(quiet[32 * bands + target]);
    expect(d).toBeGreaterThan(15);
    expect(d).toBeLessThan(25);
  });

  it("clamps to the cell budget so a deep zoom can't ask for a quarter-million FFTs", () => {
    const cells = spectroFromArray(sine(1000, 2), SR, 99999, 99999);
    expect(cells.length).toBe(SPECTRO_MAX_TIME_BINS * SPECTRO_MAX_BANDS);
  });

  it("returns an empty tile for an empty window rather than throwing", () => {
    expect(spectroFromArray(new Float32Array(0), SR, 16, 16).length).toBe(16 * 16);
  });

  it("quantises across the configured range, and cellToDb inverts it", () => {
    // The cells are dB, not pixels — that is what lets the client restretch
    // contrast from cache. So the invariant that matters is round-tripping: the
    // same signal under different dB ranges must decode back to the same dB.
    const x = sine(1000, 0.5, 0.5), bands = 64, target = bandOf(1000, bands);
    const wide = spectroFromArray(x, SR, 64, bands, { drange: 120 });
    const narrow = spectroFromArray(x, SR, 64, bands, { drange: 40 });
    const dbWide = cellToDb(wide[32 * bands + target], SPECTRO_LIMIT, 120);
    const dbNarrow = cellToDb(narrow[32 * bands + target], SPECTRO_LIMIT, 40);
    expect(Math.abs(dbWide - dbNarrow)).toBeLessThan(1.5); // quantisation step only
    expect(cellToDb(0, SPECTRO_LIMIT, SPECTRO_DRANGE)).toBe(SPECTRO_LIMIT - SPECTRO_DRANGE);
    expect(cellToDb(255, SPECTRO_LIMIT, SPECTRO_DRANGE)).toBe(SPECTRO_LIMIT);
  });

  it("keeps bands non-empty at the bottom of the log axis", () => {
    // 256 bands over a 512-bin FFT means several low bands map to one bin; an
    // empty band would read -Infinity and paint a black stripe.
    const cells = spectroFromArray(sine(60, 0.5, 0.5), SR, 32, SPECTRO_MAX_BANDS);
    const row = 16 * SPECTRO_MAX_BANDS;
    const lowest = Array.from(cells.slice(row, row + 8));
    expect(lowest.some((v) => v > 0)).toBe(true);
  });
});
