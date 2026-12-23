// client/tile-math.ts — which tiles cover a stretch of audio, what each one is fetched with, and
// what part of it a stretch uses.
//
// In: a tile kind, a span on that kind's clock (peaks.ts TileShapes) and a zoom bucket. Out:
// request paths, tile pieces, bin ranges, peak heights and colours.
//
// Must not know: the canvas, the tile cache, the network, or which lane is being drawn.

import type { BlendBin, PeakBin } from "../lib/audio/buffer-math.js";
import { tileBins, tileSec, tileSpan, type EditorTileKind, type TileMode } from "./peaks.js";

/** The most time bins a spectrogram tile asks for: a column is smeared over its analysis
 *  window, so finer ones cost compute and show nothing. */
const SPECTRO_BINS = 1024;

/** The request for one tile, of recording `ref` or (when "") the main sequence of `comp`. `mode` is the
 *  band count for a spectrogram, else peak or RMS. */
export function tileUrl<K extends EditorTileKind>(kind: K, ref: string, track: string, bucket: number, index: number, mode: TileMode<K>, comp: string): string {
  const [s0, s1] = tileSpan(index, bucket), n = tileBins(bucket), span = `s0=${s0}&s1=${s1}&n=`, of = (ref ? `&ref=${ref}` : "") + (comp ? `&comp=${encodeURIComponent(comp)}` : "");
  if (kind === "S") return `/spectro?${span}${Math.min(n, SPECTRO_BINS)}&bands=${+mode || 128}&track=${track}${of}`;
  const rms = mode === "r" ? "&mode=rms" : "";
  if (kind === "b") return `/blendpeaks?${span}${n}${of}${rms}`;
  if (kind === "p") return `/peaks?${span}${n}${of}${rms}`;
  // "sr" reads the mic's file itself, so silenced audio is still there
  return `/peaks?${span}${n}&track=${track}${of}${rms}${kind === "sr" ? "&raw=1" : ""}`;
}

/** The tiles covering [t0, t1], each with the part of the span it holds. */
export function tilePieces(t0: number, t1: number, bucket: number): { index: number; a: number; b: number }[] {
  const sec = tileSec(bucket), out = [];
  for (let index = Math.floor(t0 / sec); index <= Math.floor((t1 - 1e-9) / sec); index++) {
    const [s, e] = tileSpan(index, bucket), a = Math.max(t0, s), b = Math.min(t1, e);
    if (b > a) out.push({ index, a, b });
  }
  return out;
}

/** A cached tile's place in time. It can be coarser than the tile asked for, and then it starts
 *  earlier and runs longer, so bins are always counted from the tile's own span. */
export interface TileAt { start: number; sec: number; bins: number }

/** Where [a, b] falls in the tile's bins, as fractional indices. */
export function binRange({ start, sec, bins }: TileAt, a: number, b: number): [number, number] {
  return [((a - start) / sec) * bins, ((b - start) / sec) * bins];
}

/** The loudest bin in [t0, t1]. Only bins that overlap it count: a coarse tile holds more, and a
 *  loud passage outside the window would squash the waveform in it. */
export function peakWithin(bins: readonly (PeakBin | BlendBin)[], start: number, sec: number, t0: number, t1: number): number {
  const [b0, b1] = binRange({ start, sec, bins: bins.length }, Math.max(t0, start), Math.min(t1, start + sec));
  let pk = 0;
  for (let i = Math.max(0, Math.floor(b0)); i < Math.min(bins.length, Math.ceil(b1)); i++) pk = Math.max(pk, Math.abs(bins[i][0]), Math.abs(bins[i][1]));
  return pk;
}

export type Rgb = readonly [number, number, number];
export const parseHex = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** The mix of the tracks' colours, weighted by how much of the sound each one holds. Runs once
 *  per bin drawn, so it takes parsed colours. */
export function blendColour(fracs: readonly number[], colours: readonly Rgb[]): string {
  let r = 0, g = 0, b = 0, total = 0;
  for (let i = 0; i < fracs.length; i++) {
    const w = fracs[i], c = colours[i % colours.length];
    r += c[0] * w; g += c[1] * w; b += c[2] * w; total += w;
  }
  if (total <= 0) { [r, g, b] = colours[0]; total = 1; }
  return `rgb(${Math.round(r / total)},${Math.round(g / total)},${Math.round(b / total)})`;
}

/**
 * Colour of a spectrogram byte (0 = -78 dBFS, 255 = -8), three entries per byte.
 *
 * Bytes are stretched between -65 and -19 dBFS, where speech sits; the whole capture range on one
 * map read washed out. The map is inferno: its lightness only ever rises, so it reads without
 * telling red from green.
 */
export const SPECTRO_LUT: Uint8Array = (() => {
  const stops = [[0, 0, 4], [11, 7, 45], [40, 11, 84], [76, 17, 108], [111, 26, 110], [147, 38, 103],
    [181, 54, 85], [212, 80, 58], [236, 113, 26], [250, 159, 12], [251, 192, 40], [252, 255, 164]];
  const black = 48, white = 215, lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = Math.max(0, Math.min(1, (i - black) / (white - black))) * (stops.length - 1);
    const j = Math.min(stops.length - 2, Math.floor(t));
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = stops[j][c] + (stops[j + 1][c] - stops[j][c]) * (t - j);
  }
  return lut;
})();
