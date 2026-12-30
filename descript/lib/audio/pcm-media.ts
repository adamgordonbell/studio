/**
 * pcm-media.ts — a mix's recordings, read from the decoded copies an editor already has.
 *
 *   in      by asset, its decoded copy (wav-peaks.ts) and its audio file
 *   out     the recordings as the mix has them, for renderMix at PEAKS_CACHE_SR
 *   owns    what the decoder does to the level of a stereo file, undone
 *   not     decoding, or fetching
 *
 * 16 kHz is enough to say how loud a thing is; what is exported is mixed from the originals (cli/original-media.ts).
 */
import fs from "node:fs";
import type { ChunkInfo, MediaSource } from "./mixdown-render.js";
import { probeAudio } from "./mixdown-media.js";
import { decodeToCachedPcm, PEAKS_CACHE_SR, readMixWindow } from "./wav-peaks.js";

interface Copy { file: string; scale: number }

export class PcmMedia implements MediaSource {
  private constructor(private readonly copies: ReadonlyMap<string, Copy>) {}

  /** `fetch`: an asset's audio file. */
  static async open(assets: Iterable<string>, fetch: (asset: string) => Promise<string>): Promise<PcmMedia> {
    const copies = new Map<string, Copy>();
    for (const a of new Set(assets)) {
      const audio = await fetch(a);
      // ffmpeg's `-ac 1` adds the two sides at 0.707 each, where a mix has their mean (originalConversionArgs)
      copies.set(a, { file: await decodeToCachedPcm(audio), scale: (await channelsOf(audio)) === 2 ? Math.SQRT1_2 : 1 });
    }
    return new PcmMedia(copies);
  }
  private copy(asset: string): Copy {
    const c = this.copies.get(asset);
    if (!c) throw new Error(`no decoded copy of asset ${asset}`);
    return c;
  }
  chunks(asset: string): ChunkInfo[] {
    return [{ start: 0, duration: fs.statSync(this.copy(asset).file).size / 4 / PEAKS_CACHE_SR }];
  }
  readChunk(asset: string, _: number, from: number, count: number): Promise<Float32Array> {
    const { file, scale } = this.copy(asset), out = new Float32Array(count), at = Math.max(0, from);
    // half a frame on, so that no rounding of a time takes the frame before
    const x = readMixWindow([file], (at + 0.5) / PEAKS_CACHE_SR, (from + count + 0.5) / PEAKS_CACHE_SR);
    for (let i = 0; i < x.length && at - from + i < count; i++) out[at - from + i] = x[i] * scale;
    return Promise.resolve(out);
  }
}

const channels = new Map<string, Promise<number>>();
function channelsOf(file: string): Promise<number> {
  const { size, mtimeMs } = fs.statSync(file), key = `${file}:${size}:${mtimeMs}`, had = channels.get(key);
  if (had) return had;
  const asked = probeAudio(file).then((p) => p.channels);
  channels.set(key, asked);
  asked.catch(() => channels.delete(key));
  return asked;
}
