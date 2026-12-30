/**
 * mixdown-media.ts — the samples export-wav mixes (docs/wav-export.md → "Media").
 *
 * Default: the ORIGINAL uploaded file of each asset (`OriginalMedia`). A 48 kHz PCM WAV is read
 * in place (random access into its data chunk); int → float is v / 2^(bits−1), so an s16 sample
 * survives the float mix and ffmpeg's lrintf(x·32768) unchanged. Anything else (another rate,
 * more than one channel, not PCM WAV) is converted ONCE with ffmpeg to a cached 48 kHz mono f32
 * WAV — `originalConversionArgs` pins the resampler and the downmix — and that file is read.
 *
 * `--source app-proxy` (the regression check against the app): MTS proxy fragments decoded the
 * way the app decodes them. App: LibavExportAudioDecoder (bundle 5639) runs `ffmpeg -i seg -map
 * 0:a -ar 48000 out.wav` (libav.js → s16 via lrintf(x·32768)), then the browser's decodeAudioData
 * turns int16 into float (Chromium: v/32767 above zero, v/32768 at or below). Fragment i is
 * placed at media frame floor(start_i · sr). Here: native ffmpeg decodes to f32 with SIMD off
 * (`-cpuflags 0`, closest to the wasm build's plain-C AAC decoder), then the same s16 rounding
 * and the same int16→float step.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { noteCacheUse } from "../audio-cache-dir.js";
import { floatToS16, s16ToFloat, type ChunkInfo, type MediaSource } from "./mixdown-render.js";
import { dropOldest, mustGet } from "../maps.js";

/** What the media layer needs from a segment provider (lib/transport/mts.ts MtsSegments). */
export interface SegmentFiles {
  readonly count: number;
  startFrame(i: number): number;
  /** the playlist's fragment list, seconds */
  chunkInfo(): ChunkInfo[];
  file(i: number): Promise<string>;
}

export function decodeFragment(file: string, sr = 48000): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-v", "error", "-cpuflags", "0", "-i", file, "-map", "0:a", "-ar", String(sr), "-ac", "1", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"]);
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg decode ${file}: ${err.trim()}`));
      const b = Buffer.concat(out);
      const f = new Float32Array(b.buffer, b.byteOffset, b.length >> 2);
      const r = new Float32Array(f.length);
      for (let k = 0; k < f.length; k++) r[k] = s16ToFloat(floatToS16(f[k]));
      resolve(r);
    });
  });
}

/** MediaSource over per-asset fragment providers, with a small decoded-fragment LRU. */
export class FragmentMedia implements MediaSource {
  private lru = new Map<string, Float32Array>();
  constructor(
    private providers: Map<string, SegmentFiles>,
    private sr = 48000,
    private keep = 12,
    private decode: (file: string) => Promise<Float32Array> = (f) => decodeFragment(f, sr),
  ) {}

  private async fragment(asset: string, i: number): Promise<Float32Array> {
    const key = `${asset}:${i}`;
    const hit = this.lru.get(key);
    if (hit) {
      this.lru.delete(key);
      this.lru.set(key, hit);
      return hit;
    }
    const prov = mustGet(this.providers, asset, "audio files");
    const data = await this.decode(await prov.file(i));
    this.lru.set(key, data);
    dropOldest(this.lru, this.keep);
    return data;
  }

  chunks(asset: string): ChunkInfo[] {
    const prov = this.providers.get(asset);
    if (!prov) throw new Error(`no media provider for asset ${asset}`);
    return prov.chunkInfo();
  }

  async readChunk(asset: string, i: number, from: number, count: number): Promise<Float32Array> {
    const frag = await this.fragment(asset, i);
    const x = new Float32Array(count);
    const a = Math.max(0, from);
    const b = Math.min(frag.length, from + count);
    if (b > a) x.set(frag.subarray(a, b), a - from);
    return x;
  }
}

// ─── Original uploads ───────────────────────────────────────────────────────

/** What a WAV file's fmt + data chunks say: enough to read frames in place. */
export interface WavLayout {
  /** 1 = integer PCM, 3 = IEEE float (WAVE_FORMAT_EXTENSIBLE resolved to its sub-format) */
  format: 1 | 3;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  /** byte offset of the first sample */
  dataOffset: number;
  /** frames in the data chunk (clamped to the file's length) */
  frames: number;
}

/** Parse a RIFF/WAVE header (walking chunks: LIST, bext, iXML... may precede data). null = not a PCM/float WAV we can read in place. */
export function readWavLayout(file: string): WavLayout | null {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const h = Buffer.alloc(12);
    if (fs.readSync(fd, h, 0, 12, 0) < 12 || h.toString("ascii", 0, 4) !== "RIFF" || h.toString("ascii", 8, 12) !== "WAVE") return null;
    let pos = 12;
    let fmt: Omit<WavLayout, "dataOffset" | "frames"> | null = null;
    const ch = Buffer.alloc(8);
    while (pos + 8 <= size) {
      fs.readSync(fd, ch, 0, 8, pos);
      const id = ch.toString("ascii", 0, 4);
      const len = ch.readUInt32LE(4);
      if (id === "fmt ") {
        const b = Buffer.alloc(Math.min(len, 40));
        fs.readSync(fd, b, 0, b.length, pos + 8);
        let tag = b.readUInt16LE(0);
        if (tag === 0xfffe && b.length >= 26) tag = b.readUInt16LE(24); // extensible: sub-format GUID's first two bytes
        if (tag !== 1 && tag !== 3) return null;
        fmt = { format: tag, channels: b.readUInt16LE(2), sampleRate: b.readUInt32LE(4), bitsPerSample: b.readUInt16LE(14) };
      } else if (id === "data") {
        if (!fmt) return null;
        const bpf = (fmt.bitsPerSample / 8) * fmt.channels;
        const avail = Math.min(len, size - (pos + 8)); // 0xFFFFFFFF / truncated: what is there
        return { ...fmt, dataOffset: pos + 8, frames: Math.floor(avail / bpf) };
      }
      pos += 8 + len + (len & 1);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Can this layout be mixed as-is (48 kHz mono, a sample format we decode)? */
export function readableInPlace(w: WavLayout | null, sr = 48000): boolean {
  if (!w || w.sampleRate !== sr || w.channels !== 1) return false;
  return w.format === 1 ? [16, 24, 32].includes(w.bitsPerSample) : w.bitsPerSample === 32;
}

/**
 * ffmpeg args that turn any original into what the mix reads: 48 kHz mono 32-bit float WAV.
 * Downmix = the plain mean of the channels (pan filter, explicit gains, no renormalisation).
 * Resample = swresample's windowed-sinc, pinned rather than left to defaults: filter_size 32,
 * phase_shift 10, cutoff 0.97, Kaiser β 9 (ffmpeg's swr defaults, written out). Output is f32,
 * so the resampler adds no dither or rounding of its own.
 */
export function originalConversionArgs(input: string, output: string, channels: number, sr = 48000): string[] {
  const af: string[] = [];
  if (channels > 1) {
    const g = (1 / channels).toPrecision(17);
    af.push(`pan=mono|c0=${Array.from({ length: channels }, (_, i) => `${g}*c${i}`).join("+")}`);
  }
  af.push(`aresample=${sr}:resampler=swr:filter_size=32:phase_shift=10:cutoff=0.97:filter_type=kaiser:kaiser_beta=9`);
  return ["-v", "error", "-y", "-i", input, "-map", "0:a:0", "-af", af.join(","), "-ac", "1", "-c:a", "pcm_f32le", "-f", "wav", output];
}

/** A file on this disk as the mix would play it, whole. Converted as an original is: ffmpeg's own `-ac 1` makes a
 *  stereo file 3 dB louder in float than the channel mean the mix has. */
export async function decodeAsMixed(file: string, sr = 48000): Promise<Float32Array> {
  const { channels } = await probeAudio(file), dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-mixed-")), out = path.join(dir, "mono.wav");
  try {
    await run("ffmpeg", originalConversionArgs(file, out, channels, sr));
    const w = readWavLayout(out);
    if (!w) throw new Error(`${file}: ffmpeg made nothing of it`);
    const fd = fs.openSync(out, "r");
    try {
      return readWavFrames(fd, w, 0, w.frames);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Read frames [from, from+count) of a WAV laid out as `w` into float32 (zeros outside the data). */
export function readWavFrames(fd: number, w: WavLayout, from: number, count: number): Float32Array {
  const x = new Float32Array(count);
  const a = Math.max(0, from);
  const b = Math.min(w.frames, from + count);
  if (b <= a) return x;
  const bps = w.bitsPerSample / 8;
  const buf = Buffer.alloc((b - a) * bps);
  fs.readSync(fd, buf, 0, buf.length, w.dataOffset + a * bps);
  const o = a - from;
  const n = b - a;
  if (w.format === 3) {
    for (let k = 0; k < n; k++) x[o + k] = buf.readFloatLE(k * 4);
  } else if (bps === 2) {
    for (let k = 0; k < n; k++) x[o + k] = buf.readInt16LE(k * 2) / 32768;
  } else if (bps === 3) {
    for (let k = 0; k < n; k++) x[o + k] = buf.readIntLE(k * 3, 3) / 8388608;
  } else {
    for (let k = 0; k < n; k++) x[o + k] = buf.readInt32LE(k * 4) / 2147483648;
  }
  return x;
}

/**
 * MediaSource over each asset's original file, one 48 kHz mono WAV per asset (as downloaded, or
 * its cached conversion). The whole file is ONE chunk: the renderer plays a clip as one source.
 */
export class OriginalMedia implements MediaSource {
  private files = new Map<string, { fd: number; w: WavLayout }>();
  constructor(paths: Map<string, string>, private sr = 48000) {
    for (const [asset, p] of paths) {
      const w = readWavLayout(p);
      if (!w || !readableInPlace(w, sr)) throw new Error(`${p}: not a ${sr} Hz mono PCM/float WAV — convert it first (prepareOriginal)`);
      this.files.set(asset, { fd: fs.openSync(p, "r"), w });
    }
  }

  private get(asset: string) {
    const f = this.files.get(asset);
    if (!f) throw new Error(`no original media for asset ${asset}`);
    return f;
  }

  chunks(asset: string): ChunkInfo[] {
    return [{ start: 0, duration: this.get(asset).w.frames / this.sr }];
  }

  async readChunk(asset: string, i: number, from: number, count: number): Promise<Float32Array> {
    if (i !== 0) throw new Error(`original media has one chunk, asked for ${i}`);
    const f = this.get(asset);
    return readWavFrames(f.fd, f.w, from, count);
  }

  close(): void {
    for (const f of this.files.values()) fs.closeSync(f.fd);
    this.files.clear();
  }
}

export interface PreparedOriginal {
  /** the file the mix reads */
  path: string;
  /** null when read in place; else what was converted */
  converted: null | { sampleRate: number; channels: number; how: string };
}

/**
 * The file to mix for a downloaded original: itself when readable in place, else its conversion
 * (`<file>.48k-mono-f32.wav` beside it, made once with `originalConversionArgs`).
 */
export async function prepareOriginal(file: string, sr = 48000): Promise<PreparedOriginal> {
  const w = readWavLayout(file);
  if (readableInPlace(w, sr)) return { path: file, converted: null };
  const info = w ? { sampleRate: w.sampleRate, channels: w.channels } : await probeAudio(file);
  const out = `${file}.${sr / 1000}k-mono-f32.wav`;
  const how = `${info.sampleRate} Hz × ${info.channels} ch → ${sr} Hz mono f32 (ffmpeg swr sinc${info.channels > 1 ? ", channel mean" : ""})`;
  if (fs.existsSync(out)) noteCacheUse(out);
  else {
    const tmp = `${out}.tmp`; // the cache GC's name for an in-flight/crashed write
    await run("ffmpeg", originalConversionArgs(file, tmp, info.channels, sr));
    fs.renameSync(tmp, out);
  }
  return { path: out, converted: { ...info, how } };
}

export async function probeAudio(file: string): Promise<{ sampleRate: number; channels: number }> {
  const out = await run("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels", "-of", "json", file]);
  const s = (JSON.parse(out).streams ?? [])[0];
  if (!s) throw new Error(`${file}: no audio stream`);
  return { sampleRate: Number(s.sample_rate), channels: Number(s.channels) };
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")}: ${err.trim()}`))));
  });
}
