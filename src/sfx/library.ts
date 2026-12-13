// The built-in sound-effect library (sfx/: synthesised by sfx/generate.py, so there is no licence question) and the
// little audio arithmetic the mixer needs: read and write 16-bit WAV, and BS.1770 loudness (K-weighting).
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SR = 48000;
/** The library's folder: sfx/ at the root of this checkout. */
export const LIBRARY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "sfx");

export interface LibrarySound {
  name: string;
  /** mono, SR */
  samples: Float32Array;
  /** where its energy peaks, from the start of the file */
  peakMs: number;
  /** its loudness spread over a 3 s short-term window (BS.1770, mono): what the mixer levels by */
  shortTermLufs: number;
  /** its loudest 100 ms (K-weighted, mono): what is held clear of the speech */
  hitLufs: number;
}

interface Manifest {
  sampleRate: number;
  sounds: Record<string, { file: string; peakMs: number }>;
}

let cached: Map<string, LibrarySound> | undefined;

/** Every sound in the library, by name. Read once. */
export function library(dir = LIBRARY_DIR): Map<string, LibrarySound> {
  if (cached && dir === LIBRARY_DIR) return cached;
  const manifest = JSON.parse(readFileSync(path.join(dir, "library.json"), "utf-8")) as Manifest;
  const out = new Map<string, LibrarySound>();
  for (const [name, s] of Object.entries(manifest.sounds)) {
    const { samples, sampleRate } = readWav(path.join(dir, s.file));
    if (sampleRate !== SR) throw new Error(`sfx library ${name}: ${sampleRate} Hz, the mixer wants ${SR}`);
    out.set(name, {
      name,
      samples,
      peakMs: s.peakMs,
      shortTermLufs: shortTermLufs(samples),
      hitLufs: hitLufs(samples),
    });
  }
  if (dir === LIBRARY_DIR) cached = out;
  return out;
}

/** The library's names, for messages. */
export function libraryNames(): string[] {
  return existsSync(path.join(LIBRARY_DIR, "library.json")) ? [...library().keys()] : [];
}

/** Whether the library has a sound by this name (a script's `sfx <name>` or `sfx=<name>`). */
export function isLibrarySound(name: string): boolean {
  return existsSync(path.join(LIBRARY_DIR, "library.json")) && library().has(name);
}

/** A PCM WAV (16-bit, or 32-bit float) → its first channel as floats. */
export function readWav(file: string): { samples: Float32Array; sampleRate: number } {
  const b = readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE")
    throw new Error(`${file}: not a WAV`);
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | undefined;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      if (!fmt) throw new Error(`${file}: data before fmt`);
      const bytes = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, b.length - body) / (bytes * fmt.channels));
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const at = body + i * bytes * fmt.channels;
        if (fmt.format === 3 && fmt.bits === 32) out[i] = b.readFloatLE(at);
        else if (fmt.bits === 16) out[i] = b.readInt16LE(at) / 32768;
        else throw new Error(`${file}: ${fmt.bits}-bit format ${fmt.format} not read (16-bit PCM or 32-bit float)`);
      }
      return { samples: out, sampleRate: fmt.sampleRate };
    }
    off = body + size + (size % 2);
  }
  throw new Error(`${file}: no data chunk`);
}

/** Mono floats → a 16-bit PCM WAV. */
export function writeWav(file: string, samples: Float32Array, sampleRate = SR): void {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write("WAVEfmt ", 8, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  writeFileSync(file, b);
}

function biquad(x: Float64Array, b: number[], a: number[]): Float64Array {
  const y = new Float64Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b[0] * x[i] + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

/** BS.1770 K-weighting at 48 kHz: the high shelf, then the high-pass. */
export function kWeight(x: Float32Array | Float64Array): Float64Array {
  const shelf = biquad(
    Float64Array.from(x),
    [1.53512485958697, -2.69169618940638, 1.19839281085285],
    [1, -1.69065929318241, 0.73248077421585],
  );
  return biquad(shelf, [1, -2, 1], [1, -1.99004745483398, 0.99007225036621]);
}

const lufs = (meanSquare: number) => -0.691 + 10 * Math.log10(meanSquare + 1e-12);

/** A short sound's loudness as a 3 s short-term window centred on it would read it (mono counts once). */
export function shortTermLufs(samples: Float32Array): number {
  const k = kWeight(samples);
  let sum = 0;
  for (const v of k) sum += v * v;
  return lufs(sum / Math.max(samples.length, 3 * SR));
}

/** The loudest 100 ms (K-weighted, 5 ms steps): how loud a short sound, or a stretch of speech, is at its peak. */
export function hitLufs(samples: Float32Array): number {
  const padded = new Float32Array(samples.length + Math.round(0.1 * SR));
  padded.set(samples);
  return Math.max(...loudnessSeries(padded, 100, 5));
}

/** A 16-bit PCM WAV read a window at a time, without loading the file: a long voice track's few seconds round a cue. */
export function wavWindows(file: string): { sampleRate: number; read: (fromMs: number, toMs: number) => Float32Array } {
  const fd = openSync(file, "r");
  const head = Buffer.alloc(1 << 16);
  const got = readSync(fd, head, 0, head.length, 0);
  let off = 12;
  let rate = 0;
  let channels = 1;
  let bits = 16;
  let data = -1;
  let size = 0;
  while (off + 8 <= got) {
    const id = head.toString("ascii", off, off + 4);
    const len = head.readUInt32LE(off + 4);
    if (id === "fmt ") {
      channels = head.readUInt16LE(off + 10);
      rate = head.readUInt32LE(off + 12);
      bits = head.readUInt16LE(off + 22);
    } else if (id === "data") {
      data = off + 8;
      size = len;
      break;
    }
    off += 8 + len + (len % 2);
  }
  if (data < 0 || bits !== 16) {
    closeSync(fd);
    throw new Error(`${file}: not a 16-bit PCM WAV`);
  }
  const frameBytes = 2 * channels;
  const frames = Math.floor(Math.min(size, fstatSync(fd).size - data) / frameBytes);
  return {
    sampleRate: rate,
    read: (fromMs, toMs) => {
      const a = Math.max(0, Math.round((fromMs / 1000) * rate));
      const b = Math.min(frames, Math.round((toMs / 1000) * rate));
      const out = new Float32Array(Math.max(0, b - a));
      if (b <= a) return out;
      const buf = Buffer.alloc((b - a) * frameBytes);
      readSync(fd, buf, 0, buf.length, data + a * frameBytes);
      for (let i = 0; i < b - a; i++) out[i] = buf.readInt16LE(i * frameBytes) / 32768;
      return out;
    },
  };
}

/** Loudness over windows of `windowMs`, every `hopMs` (K-weighted mean square → LUFS). */
export function loudnessSeries(samples: Float32Array, windowMs: number, hopMs: number): number[] {
  const k = kWeight(samples);
  const cum = new Float64Array(k.length + 1);
  for (let i = 0; i < k.length; i++) cum[i + 1] = cum[i] + k[i] * k[i];
  const w = Math.round((windowMs / 1000) * SR);
  const h = Math.round((hopMs / 1000) * SR);
  const out: number[] = [];
  for (let i = 0; i + w <= k.length; i += h) out.push(lufs((cum[i + w] - cum[i]) / w));
  return out;
}

/** Integrated loudness (BS.1770-4: 400 ms blocks, 75% overlap, absolute −70 and relative −10 gates). */
export function integratedLufs(samples: Float32Array): number | null {
  const blocks = loudnessSeries(samples, 400, 100).filter((l) => l > -70);
  if (blocks.length === 0) return null;
  const mean = (ls: number[]) => 10 * Math.log10(ls.reduce((s, l) => s + 10 ** (l / 10), 0) / ls.length);
  const gate = mean(blocks) - 10;
  const kept = blocks.filter((l) => l > gate);
  return mean(kept);
}
