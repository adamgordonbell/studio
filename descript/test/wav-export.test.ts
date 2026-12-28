/**
 * export-wav. Two halves:
 *
 * 1. The app-proxy path (`--source app-proxy`, schedule "app-chunks") against the app's own export
 *    (ep125 "draft6", Export → Audio → WAV, 48 kHz): the regression check that the fades, gain,
 *    summing and rounding are the app's.
 * 2. The default path (original uploads, one source per clip): the WAV reader, the conversion of a
 *    non-48 kHz / stereo original, bit-exact pass-through, crossfades, and no chunk slip.
 *
 * Each fixture case under test/fixtures/wav-export/<case>/ holds the MixTimeline clips that sound
 * in a short range, the asset chunk lists, the decoded proxy slices the renderer reads, and the
 * app's samples for that range (built by scripts/wav-export-fixture.ts from the full export and the
 * cached MTS fragments). Decoding is outside the test, so the bar is the whole port downstream of
 * it — chunk scheduling, crossfades, AudioParam ramps, float summing, s16 conversion — and the
 * residual left is the AAC decoder's near-tie rounding: at most 1 LSB on a few samples.
 *
 *   crossfade   15.0–15.4 s  a 10 ms crossfade on both tracks (clip-to-clip edit)
 *   late-chunk  214.6–215.0 s  a chunk scheduled after its clip started: the app plays it one
 *               frame early, which a clip-level (not chunk-level) renderer misses by a whole sample
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  AudioParam,
  floatToS16,
  renderMix,
  s16ToFloat,
  schedulePlays,
  type ChunkInfo,
  type MediaSource,
} from "../lib/audio/mixdown-render.js";
import { OriginalMedia, prepareOriginal, readWavFrames, readWavLayout } from "../lib/audio/mixdown-media.js";
import { buildMixTimeline, UnsupportedMix, type MixClip, type MixTimeline } from "../lib/mixdown.js";
import type { Composition, DescriptDocument, Effect } from "../lib/types.js";

const DIR = path.join(import.meta.dirname, "fixtures", "wav-export");

interface Case {
  f0: number;
  f1: number;
  timeline: MixTimeline;
  chunks: Record<string, ChunkInfo[]>;
  reads: { assetGuid: string; chunk: number; from: number; count: number; file: string }[];
}

function load(name: string) {
  const dir = path.join(DIR, name);
  const c = JSON.parse(fs.readFileSync(path.join(dir, "case.json"), "utf8")) as Case;
  const reads = c.reads.map((r) => {
    const b = fs.readFileSync(path.join(dir, r.file));
    return { ...r, x: new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)) };
  });
  const media: MediaSource = {
    chunks: (g) => c.chunks[g],
    readChunk: async (g, i, from, count) => {
      const r = reads.find((r) => r.assetGuid === g && r.chunk === i && r.from <= from && from + count <= r.from + r.count);
      if (!r) throw new Error(`fixture has no media for ${g} chunk ${i} [${from}, +${count})`);
      return r.x.slice(from - r.from, from - r.from + count);
    },
  };
  const b = fs.readFileSync(path.join(dir, "app-export.s16"));
  const app = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  return { c, media, app };
}

async function render(name: string, opt: { prefetch?: number } = {}) {
  const { c, media, app } = load(name);
  const out: number[] = [];
  await renderMix(c.timeline, media, { f0: c.f0, f1: c.f1, schedule: "app-chunks", prefetch: opt.prefetch, onWindow: (p) => void out.push(...p) });
  let nz = 0;
  let max = 0;
  for (let k = 0; k < app.length; k++) {
    const d = Math.abs(app[k] - out[k]);
    if (d) nz++;
    max = Math.max(max, d);
  }
  return { n: app.length, len: out.length, nz, max };
}

describe("export-wav vs the app's export", () => {
  for (const name of ["crossfade", "late-chunk"]) {
    it(`${name}: sample-exact length, residual ≤ 1 LSB on < 0.1% of samples`, async () => {
      const r = await render(name);
      expect(r.len).toBe(r.n);
      expect(r.max).toBeLessThanOrEqual(1);
      expect(r.nz / r.n).toBeLessThan(0.001);
    });
  }

  it("late-chunk: without chunk-level scheduling the range is a sample off", async () => {
    // an infinite prefetch window schedules every chunk at t = 0 (no re-anchoring)
    const r = await render("late-chunk", { prefetch: Infinity });
    expect(r.max).toBeGreaterThan(100);
  });
});

describe("engine pieces", () => {
  it("AudioParam linear ramp: double accumulator, frames from Math.round", () => {
    const P = new AudioParam(1, 48000);
    P.cancelScheduledValues(0);
    P.setValueAtTime(0, 0);
    P.linearRampToValueAtTime(0, 1 / 48000 * 10);
    P.linearRampToValueAtTime(1, 1 / 48000 * 20);
    const v = P.block(0);
    expect(v[10]).toBe(0);
    expect(v[15]).toBe(Math.fround(0.5));
    expect(v[20]).toBe(1);
  });

  it("int16 ↔ float conversions match Chromium decode / ffmpeg flt→s16", () => {
    expect(s16ToFloat(32767)).toBe(1);
    expect(s16ToFloat(-32768)).toBe(-1);
    expect(floatToS16(1)).toBe(32767);
    expect(floatToS16(2.5 / 32768)).toBe(2); // ties to even
    expect(floatToS16(3.5 / 32768)).toBe(4);
  });

  it("a chunk scheduled after its clip started is re-anchored", () => {
    const chunks = Array.from({ length: 10 }, (_, i) => ({ start: i * 10, duration: 10 }));
    // offset and mediaOffset with different sub-frame parts; clip runs past the 30 s window
    const clip = { id: "c", mediaRefId: "m", assetGuid: "a", offset: 1.00000625, mediaOffset: 2.0000104, duration: 50, speed: 1, gain: 1, keyframes: [] };
    const plays = schedulePlays(clip, chunks);
    const S = Math.ceil(1.00000625 * 48000);
    const M = Math.ceil(2.0000104 * 48000);
    expect(plays[0]).toMatchObject({ chunk: 0, when: S, from: M });
    const rest = plays.slice(1);
    const early = rest.filter((p) => p.when === S + p.chunk * 480000 - M);
    const late = rest.filter((p) => p.when !== S + p.chunk * 480000 - M);
    expect(early.map((p) => p.chunk)).toEqual([1, 2, 3]);
    expect(late.map((p) => p.chunk)).toEqual([4, 5]);
    for (const p of late) expect(p.when).toBe(S + p.chunk * 480000 - M - 1);
  });
});

// ─── default path: original uploads ──────────────────────────────────────────

const SR = 48000;

/** A WAV with a LIST chunk ahead of data (as Descript's and ffmpeg's files have). */
function writeWav(file: string, samples: Buffer, o: { format?: 1 | 3; bits?: number; channels?: number; sr?: number } = {}): void {
  const format = o.format ?? 1;
  const bits = o.bits ?? 16;
  const ch = o.channels ?? 1;
  const sr = o.sr ?? SR;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(format, 0);
  fmt.writeUInt16LE(ch, 2);
  fmt.writeUInt32LE(sr, 4);
  fmt.writeUInt32LE((sr * ch * bits) / 8, 8);
  fmt.writeUInt16LE((ch * bits) / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  const chunk = (id: string, body: Buffer) => {
    const h = Buffer.alloc(8);
    h.write(id, 0, "ascii");
    h.writeUInt32LE(body.length, 4);
    return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]);
  };
  const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", fmt), chunk("LIST", Buffer.from("INFOISFT\x05\x00\x00\x00abcd\x00\x00", "latin1")), chunk("data", samples)]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  fs.writeFileSync(file, Buffer.concat([riff, body]));
}

function s16(values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

/** deterministic full-scale-ish s16 noise, every value distinct enough to catch a 1-frame slip */
function noise(n: number): Int16Array {
  const x = new Int16Array(n);
  let r = 12345;
  for (let k = 0; k < n; k++) {
    r = (r * 1103515245 + 12345) & 0x7fffffff;
    x[k] = (r >> 8) % 20000 - 10000;
  }
  return x;
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wav-export-"));
}

function clip(o: Partial<MixClip> & Pick<MixClip, "offset" | "mediaOffset" | "duration">): MixClip {
  return { id: "c", mediaRefId: "m", assetGuid: "a", speed: 1, gain: 1, keyframes: [], ...o };
}

function timeline(clips: MixClip[], duration: number): MixTimeline {
  return { compId: "x", compName: "t", duration, masterGain: 1, groupGain: 1, tracks: [{ label: "t", gain: 1, clips }] };
}

async function renderAll(tl: MixTimeline, media: MediaSource, schedule: "clip" | "app-chunks" = "clip"): Promise<Int16Array> {
  const out: Int16Array[] = [];
  await renderMix(tl, media, { schedule, onWindow: (p) => void out.push(p.slice()) });
  const all = new Int16Array(out.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of out) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

/** an in-memory s16 asset as a MediaSource, whole (one chunk) or in 10 s chunks like the MTS proxy */
function arrayMedia(x: Int16Array, chunkSeconds?: number): MediaSource {
  const f = Float32Array.from(x, (v) => v / 32768);
  const step = chunkSeconds ? chunkSeconds * SR : f.length;
  const chunks: ChunkInfo[] = [];
  for (let s = 0; s < f.length; s += step) chunks.push({ start: s / SR, duration: Math.min(step, f.length - s) / SR });
  return {
    chunks: () => chunks,
    readChunk: async (_g, i, from, count) => {
      const base = Math.round(chunks[i].start * SR);
      const len = Math.round(chunks[i].duration * SR);
      const r = new Float32Array(count);
      for (let k = 0; k < count; k++) {
        const j = from + k;
        if (j >= 0 && j < len) r[k] = f[base + j];
      }
      return r;
    },
  };
}

describe("original media", () => {
  it("reads s16 / s24 / f32 WAVs in place, past a LIST chunk, v / 2^(bits−1)", () => {
    const d = tmpDir();
    writeWav(path.join(d, "a.wav"), s16([0, 1, -1, 32767, -32768]));
    const w = readWavLayout(path.join(d, "a.wav"))!;
    expect(w).toMatchObject({ format: 1, channels: 1, sampleRate: SR, bitsPerSample: 16, frames: 5 });
    const fd = fs.openSync(path.join(d, "a.wav"), "r");
    expect([...readWavFrames(fd, w, -1, 7)]).toEqual([0, 0, 1 / 32768, -1 / 32768, 32767 / 32768, -1, 0]);
    fs.closeSync(fd);

    const b24 = Buffer.alloc(6);
    b24.writeIntLE(4194304, 0, 3);
    b24.writeIntLE(-8388608, 3, 3);
    writeWav(path.join(d, "b.wav"), b24, { bits: 24 });
    const w24 = readWavLayout(path.join(d, "b.wav"))!;
    const fd24 = fs.openSync(path.join(d, "b.wav"), "r");
    expect([...readWavFrames(fd24, w24, 0, 2)]).toEqual([0.5, -1]);
    fs.closeSync(fd24);

    const bf = Buffer.alloc(8);
    bf.writeFloatLE(0.25, 0);
    bf.writeFloatLE(-0.75, 4);
    writeWav(path.join(d, "c.wav"), bf, { format: 3, bits: 32 });
    const wf = readWavLayout(path.join(d, "c.wav"))!;
    const fdf = fs.openSync(path.join(d, "c.wav"), "r");
    expect([...readWavFrames(fdf, wf, 0, 2)]).toEqual([0.25, -0.75]);
    fs.closeSync(fdf);
    fs.rmSync(d, { recursive: true });
  });

  it("a 44.1 kHz stereo original is converted once to 48 kHz mono f32 (channel mean)", async () => {
    const d = tmpDir();
    const src = path.join(d, "x.audio");
    // 1 s, 1 kHz: left 0.4, right 0.2 → mean 0.3
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*1000*t)|0.2*sin(2*PI*1000*t):s=44100:d=1", "-c:a", "pcm_s16le", "-f", "wav", src]);
    const p = await prepareOriginal(src);
    expect(p.converted).toMatchObject({ sampleRate: 44100, channels: 2 });
    expect(readWavLayout(p.path)).toMatchObject({ format: 3, channels: 1, sampleRate: SR, bitsPerSample: 32 });
    const w = readWavLayout(p.path)!;
    expect(Math.abs(w.frames - SR)).toBeLessThanOrEqual(1);
    const fd = fs.openSync(p.path, "r");
    const x = readWavFrames(fd, w, 4800, 38400);
    fs.closeSync(fd);
    const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.299);
    expect(peak).toBeLessThan(0.301);
    expect((await prepareOriginal(src)).path).toBe(p.path); // cached
    fs.rmSync(d, { recursive: true });
  });

  it("one clip, gain 1, no fades: the original's s16 samples come out bit-exact", async () => {
    const d = tmpDir();
    const x = noise(SR * 2);
    writeWav(path.join(d, "a.wav"), Buffer.from(x.buffer));
    const media = new OriginalMedia(new Map([["a", path.join(d, "a.wav")]]));
    const out = await renderAll(timeline([clip({ offset: 0.25, mediaOffset: 0.5, duration: 1 })], 1.5), media);
    media.close();
    expect(out.length).toBe(Math.ceil(1.5 * SR));
    expect([...out.subarray(0, 0.25 * SR)].every((v) => v === 0)).toBe(true);
    expect([...out.subarray(0.25 * SR, 1.25 * SR)]).toEqual([...x.subarray(0.5 * SR, 1.5 * SR)]);
    fs.rmSync(d, { recursive: true });
  });

  it("no chunk slip: a 50 s clip plays media frame M + (n − S) throughout (app-chunks slips late chunks)", async () => {
    const x = noise(SR * 60);
    // offset and mediaOffset with different sub-frame parts (the slip's precondition)
    const c = clip({ offset: 1.00000625, mediaOffset: 2.0000104, duration: 50 });
    const tl = timeline([c], 52);
    const S = Math.ceil(1.00000625 * SR);
    const M = Math.ceil(2.0000104 * SR);
    const ours = await renderAll(tl, arrayMedia(x));
    let bad = 0;
    for (let n = S; n < S + 50 * SR; n++) if (ours[n] !== x[M + n - S]) bad++;
    expect(bad).toBe(0);
    const app = await renderAll(tl, arrayMedia(x, 10), "app-chunks");
    let slipped = 0;
    for (let n = S; n < S + 50 * SR; n++) if (app[n] !== x[M + n - S]) slipped++;
    expect(slipped).toBeGreaterThan(SR * 10); // the chunks scheduled after the clip started
  });

  it("10 ms crossfade at a cut: complementary linear ramps, constant media stays constant", async () => {
    const x = new Int16Array(SR * 4).fill(16384); // 0.5
    // as lib/mixdown.ts builds a clip-to-clip edit: A fades out over its last 10 ms, B starts 10 ms early fading in
    const a = clip({ offset: 0, mediaOffset: 0, duration: 1.005, keyframes: [{ offset: 0, value: 1 }, { offset: 0.995, value: 1 }, { offset: 1.005, value: 0 }] });
    const b = clip({ id: "b", offset: 0.995, mediaOffset: 2, duration: 1, keyframes: [{ offset: 2, value: 0 }, { offset: 2.01, value: 1 }, { offset: 3, value: 1 }] });
    const out = await renderAll(timeline([a, b], 1.995), arrayMedia(x));
    const lo = Math.round(0.995 * SR);
    const hi = Math.round(1.005 * SR);
    for (let n = lo - 10; n < hi + 10; n++) expect(Math.abs(out[n] - 16384)).toBeLessThanOrEqual(1);
  });
});

describe("a volume set on one clip", () => {
  /** One recording, played by one clip of the composition with `effects` on it. */
  const gainOf = (effects: Effect[], gain?: number) => {
    const taus = [{ id: "a", text: { string: "one" }, audioSegment: { mediaRefId: "R", offset: 4, duration: 2, gain, speed: 1, effects } }];
    const comp = { id: "c", name: "comp", timeline: { superTau: { taus } } } as unknown as Composition;
    const doc = {
      documentVersion: 1, projectId: "t", transcripts: [], sequenceScenes: [], compositions: [comp],
      mediaLibrary: { mediaRefs: [{ id: "R", assetGuid: "G", audio: {} }] },
    } as unknown as DescriptDocument;
    return buildMixTimeline(doc, comp).tracks.flatMap((t) => t.clips.map((c) => c.gain));
  };
  const volume = (values: number[], isDisabled = false) =>
    ({ id: "v", type: "volume", isDisabled, keyframes: values.map((value, i) => ({ offset: 4 + i, value })) }) as unknown as Effect;

  it("with one keyframe is the level of the whole clip, times the clip's own gain", () => {
    expect(gainOf([volume([2.5])])).toEqual([2.5]);
    expect(gainOf([volume([2.5])], 0.5)).toEqual([1.25]);
    expect(gainOf([])).toEqual([1]);
  });

  it("switched off changes nothing", () => {
    expect(gainOf([volume([2.5], true)])).toEqual([1]);
  });

  it("that moves, or any other effect, is still refused", () => {
    expect(() => gainOf([volume([1, 2])])).toThrow(UnsupportedMix);
    expect(() => gainOf([{ ...volume([1]), type: "compressor" }])).toThrow(/clip effects/);
  });
});

/** Two tracks of one sequence, or recording "R", under the composition's `clips`. */
type Fades = { fadeInDuration?: number; fadeOutDuration?: number };
interface Laid { ref: "S" | "R"; from: number; long: number; struck?: true; fades?: Fades; speed?: number }
/** The track of the sequence is one clip of 0-10 s and one of 10-20 s, of file "T" from its 100th second. */
function mixOf(clips: Laid[]): MixTimeline {
  const tau = (id: string, mediaRefId: string, offset: number, duration: number, more: object = {}, speed = 1) =>
    ({ id, text: { string: id }, audioSegment: { mediaRefId, offset, duration, speed, gain: 1, effects: [], ...more } });
  const comp = {
    id: "c", name: "comp",
    timeline: { superTau: { taus: clips.map((c, i) => ({ ...tau(`c${i}`, c.ref, c.from, c.long, c.fades ? { audioFades: c.fades } : {}, c.speed), ...(c.struck ? { isBlocked: true } : {}) })) } },
  } as unknown as Composition;
  const doc = {
    documentVersion: 1, projectId: "t", transcripts: [], compositions: [comp],
    sequenceScenes: [{ id: "track", name: "Track", type: "sequence", effects: [], timeline: { superTau: { taus: [tau("t0", "T", 100, 10), tau("t1", "T", 110, 10)] } } }],
    mediaLibrary: { mediaRefs: [
      { id: "S", audio: { trackSceneIds: ["track"] } }, { id: "T", assetGuid: "GT", audio: {} }, { id: "R", assetGuid: "GR", audio: {} },
    ] },
  } as unknown as DescriptDocument;
  return buildMixTimeline(doc, comp);
}
const played = (tl: MixTimeline, asset: "GT" | "GR") => tl.tracks.flatMap((t) => t.clips.filter((c) => c.assetGuid === asset));

describe("a struck clip of the composition", () => {
  it("is not there: what follows starts where it would have, and crossfades with what is before it", () => {
    const with_ = mixOf([{ ref: "S", from: 1, long: 2 }, { ref: "S", from: 3, long: 1, struck: true }, { ref: "S", from: 4, long: 2 }]);
    const without = mixOf([{ ref: "S", from: 1, long: 2 }, { ref: "S", from: 4, long: 2 }]);
    expect(with_.duration).toBe(4);
    expect(with_.tracks).toEqual(without.tracks);
  });
  it("is not asked what the export cannot play, and brings no track of its own", () => {
    const tl = mixOf([{ ref: "R", from: 0, long: 2 }, { ref: "S", from: 3, long: 1, struck: true, speed: 2 }]);
    expect(tl.duration).toBe(2);
    expect(tl.tracks).toHaveLength(1);
  });
});

describe("fades set on a clip of the composition", () => {
  const at = (n: number): unknown => expect.closeTo(n, 9);
  const key = (offset: number, value: number) => ({ offset: at(offset), value: at(value) });

  it("on a recording, are its own in place of the 5 ms", () => {
    const [c] = played(mixOf([{ ref: "R", from: 50, long: 4, fades: { fadeInDuration: 1, fadeOutDuration: 0.5 } }]), "GR");
    expect(c).toMatchObject({ offset: 0, duration: 4, mediaOffset: 50 });
    expect(c.keyframes).toEqual([key(50, 0), key(51, 1), key(53.5, 1), key(54, 0)]);
    expect(c.curves ?? []).toEqual([]);
  });
  it("over a sequence, are a curve on each track's clips, times the 5 ms at each clip's edges", () => {
    // 9-12 s of the sequence: the last second of one clip and the first two of the next, faded in over 2 s
    const [a, b] = played(mixOf([{ ref: "S", from: 9, long: 3, fades: { fadeInDuration: 2 } }]), "GT");
    expect(a.curves).toEqual([[key(109, 0), key(110, 0.5)]]);
    expect(b.curves).toEqual([[key(110, 0.5), key(111, 1)]]);
    expect(a.keyframes).toEqual([key(109, 0), key(109.005, 1), key(109.995, 1), key(110.005, 0)]);
  });
  it("over a sequence, no curve on a clip the fade does not reach", () => {
    const [a, b] = played(mixOf([{ ref: "S", from: 8, long: 4, fades: { fadeInDuration: 1 } }]), "GT");
    expect(a.curves).toHaveLength(1);
    expect(b.curves ?? []).toEqual([]);
  });
  it("a crossfade (below zero) goes to the clip at that edge, in place of its 5 ms", () => {
    const [a, b] = played(mixOf([{ ref: "S", from: 1, long: 2, fades: { fadeOutDuration: -0.1 } }, { ref: "S", from: 5, long: 2, fades: { fadeInDuration: -0.1 } }]), "GT");
    expect(a).toMatchObject({ offset: 0, duration: at(2.1) });
    expect(a.keyframes.slice(2)).toEqual([key(102.9, 1), key(103.1, 0)]);
    expect(b).toMatchObject({ offset: at(1.9), mediaOffset: at(104.9) });
    expect(b.keyframes.slice(0, 2)).toEqual([key(104.9, 0), key(105.1, 1)]);
    expect([...(a.curves ?? []), ...(b.curves ?? [])]).toEqual([]);
  });
  it("is heard: half as loud half way through the fade", async () => {
    const x = new Int16Array(SR * 4).fill(16384);
    const c = clip({ offset: 0, mediaOffset: 0, duration: 4, curves: [[{ offset: 0, value: 0 }, { offset: 2, value: 1 }, { offset: 4, value: 1 }]] });
    const out = await renderAll(timeline([c], 4), arrayMedia(x));
    expect([0, 1, 2, 3].map((s) => Math.round(out[s * SR] / 16.384))).toEqual([0, 500, 1000, 1000]);
  });
});
