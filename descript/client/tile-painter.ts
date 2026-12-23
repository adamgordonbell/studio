// client/tile-painter.ts — paints waveforms and spectrograms from cached tiles (peaks.ts).
//
// In: a canvas context, a span on the tile kind's clock and the device-px box to fill. Out:
// pixels, and a fetch for every tile that is missing; `repaint` runs as each arrives. Until then
// the nearest coarser tile stands in, so nothing goes blank.
//
// Must not know: the store's view, the segments, scroll or zoom. Each lane makes its own painter
// with its own repaint. The two never wait on the same tile: their kinds differ (fold lane p and
// b, source lane s, sr and S).

import { store } from "./store.js";
import { enqueueFetch, getTile, nearestTile, putTile, tileKey, tileSec, type EditorTileKind, type TileData, type TileMode, type WaveMode, type WaveTileKind } from "./peaks.js";
import { binRange, blendColour, parseHex, peakWithin, SPECTRO_LUT, tilePieces, tileUrl } from "./tile-math.js";
import { TRACKCOLS } from "./paint.js";
import type { BlendBin, PeakBin } from "../lib/audio/buffer-math.js";

type Ctx2D = CanvasRenderingContext2D;
/** Whose audio: a recording, one of its tracks ("" = all mixed), at a zoom bucket. */
export interface TileSource { ref: string; track: string; bucket: number }
/** Device px. */
export interface Box { x: number; y: number; w: number; h: number }

export interface TilePainter {
  wave(ctx: Ctx2D, kind: "p" | "s" | "sr", src: TileSource, t0: number, t1: number, box: Box, colour: string, gain: number): void;
  /** the mixed wave, each bin in the colours of the tracks that sound in it */
  blend(ctx: Ctx2D, src: TileSource, t0: number, t1: number, box: Box, gain: number): void;
  spectro(ctx: Ctx2D, src: TileSource, t0: number, t1: number, box: Box, bands: number): void;
  /** the loudest cached level in the span, 0 with nothing cached; fetches nothing */
  peak(kind: WaveTileKind, src: TileSource, t0: number, t1: number): number;
}

const TRACK_RGB = TRACKCOLS.map(parseHex);
const waveMode = (): WaveMode => (store.state.prefs.rms ? "r" : "p");

/** Bins [b0, b1) across the box. */
function paintBins(ctx: Ctx2D, bins: readonly (PeakBin | BlendBin)[], b0: number, b1: number, { x, y, w, h }: Box, gain: number, colour?: (i: number) => string): void {
  if (b1 <= b0) return;
  const mid = y + h / 2, ppb = w / (b1 - b0);
  for (let i = Math.max(0, Math.floor(b0)); i < Math.min(bins.length, Math.ceil(b1)); i++) {
    const top = mid - Math.min(1, bins[i][1] * gain) * h * 0.46, bottom = mid - Math.max(-1, bins[i][0] * gain) * h * 0.46;
    if (colour) ctx.fillStyle = colour(i);
    ctx.fillRect(x + (i - b0) * ppb, top, Math.max(1, ppb), Math.max(1, bottom - top));
  }
}

export function createTilePainter(repaint: () => void): TilePainter {
  let scratch: HTMLCanvasElement | null = null;   // cells are painted here 1:1, then stretched

  /** The tile, or a coarser one in its place while it is fetched. */
  function tileOrNearest<K extends EditorTileKind>(kind: K, { ref, track, bucket }: TileSource, index: number, mode: TileMode<K>): { bins: TileData<K>; start: number; sec: number } | null {
    const key = tileKey(kind, ref, track, bucket, index, mode), bins = getTile(kind, key);
    if (bins !== undefined) return { bins, start: index * tileSec(bucket), sec: tileSec(bucket) };
    enqueueFetch(tileUrl(kind, ref, track, bucket, index, mode, store.state.view.comp), key, (p) => { putTile(kind, key, p); repaint(); }, kind === "S");
    const near = nearestTile(kind, ref, track, mode, index, bucket);
    return near && { bins: near.bins, start: near.tileIndex * tileSec(near.bucket), sec: tileSec(near.bucket) };
  }

  /** `paint` for each tile piece of the span: the tile, its bin range and its box. */
  function eachPiece<K extends EditorTileKind>(
    kind: K, src: TileSource, mode: TileMode<K>, perBin: number, t0: number, t1: number, box: Box,
    paint: (bins: TileData<K>, b0: number, b1: number, box: Box) => void,
  ): void {
    if (t1 <= t0 || box.w <= 0) return;
    const xOf = (t: number): number => box.x + ((t - t0) / (t1 - t0)) * box.w;
    for (const { index, a, b } of tilePieces(t0, t1, src.bucket)) {
      const tile = tileOrNearest(kind, src, index, mode), n = tile ? Math.floor(tile.bins.length / perBin) : 0;
      if (!tile || !n) continue;
      const [b0, b1] = binRange({ start: tile.start, sec: tile.sec, bins: n }, a, b);
      paint(tile.bins, b0, b1, { ...box, x: xOf(a), w: xOf(b) - xOf(a) });
    }
  }

  /** Cells [b0, b1) of a flat time-by-band array. */
  function paintCells(ctx: Ctx2D, cells: Uint8Array, bands: number, b0: number, b1: number, { x, y, w, h }: Box): void {
    const t0 = Math.max(0, Math.floor(b0)), cols = Math.max(t0 + 1, Math.ceil(b1)) - t0;
    if (w <= 0 || h <= 0 || bands <= 0) return;
    scratch ??= document.createElement("canvas");
    if (scratch.width < cols || scratch.height < bands) { scratch.width = Math.max(scratch.width, cols); scratch.height = Math.max(scratch.height, bands); }
    const sctx = scratch.getContext("2d");
    if (!sctx) return;
    const img = sctx.createImageData(cols, bands), d = img.data;
    for (let t = 0; t < cols; t++) for (let b = 0; b < bands; b++) {
      const v = cells[(t0 + t) * bands + b] | 0, o = ((bands - 1 - b) * cols + t) * 4;   // band 0, the lowest, at the bottom
      for (let c = 0; c < 3; c++) d[o + c] = SPECTRO_LUT[v * 3 + c];
      d[o + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(scratch, 0, 0, cols, bands, x, y, w, h);
  }

  return {
    wave(ctx, kind, src, t0, t1, box, colour, gain) {
      ctx.fillStyle = colour;
      eachPiece(kind, src, waveMode(), 1, t0, t1, box, (bins, b0, b1, at) => paintBins(ctx, bins, b0, b1, at, gain));
    },
    blend(ctx, src, t0, t1, box, gain) {
      eachPiece("b", src, waveMode(), 1, t0, t1, box, (bins, b0, b1, at) => paintBins(ctx, bins, b0, b1, at, gain, (i) => blendColour(bins[i][2] || [1], TRACK_RGB)));
    },
    spectro(ctx, src, t0, t1, box, bands) {
      eachPiece("S", src, bands, bands, t0, t1, box, (cells, b0, b1, at) => paintCells(ctx, cells, bands, b0, b1, at));
    },
    peak(kind, { ref, track, bucket }, t0, t1) {
      let pk = 0;
      for (const { index } of tilePieces(t0, t1, bucket)) {
        const near = nearestTile(kind, ref, track, waveMode(), index, bucket);
        if (near) pk = Math.max(pk, peakWithin(near.bins, near.tileIndex * tileSec(near.bucket), tileSec(near.bucket), t0, t1));
      }
      return pk;
    },
  };
}
