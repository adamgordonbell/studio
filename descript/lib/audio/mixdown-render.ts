/**
 * mixdown-render.ts — play a MixTimeline (lib/mixdown.ts) with the mixing rules of Descript's
 * export engine. Spec + citations: docs/wav-export.md.
 *
 * Kept from the app (its real mixing behaviour), at 48 kHz in 128-frame blocks, float32:
 *   - a clip starts at frame ceil(snap(offset·sr)), reads media from ceil(snap(mediaOffset·sr)),
 *     for floor(snap(duration·speed·sr)) frames (computeStart/EndSampleFrames, snap = round to
 *     1/1024 of a frame);
 *   - its fade is a GainNode whose AudioParam gets setValueAtTime(first, 0) then one
 *     linearRampToValueAtTime per keyframe; event frames are Math.round(t·sr) and a ramp is a
 *     double accumulator `r += grow` stored to float32 (`AudioParam` below is that code);
 *   - clips sum into their track, tracks into the mix, in timeline order, in float32;
 *   - the float mix goes to s16 as ffmpeg's f32le → pcm_s16le does: lrintf(x·32768) clipped, no dither.
 *
 * Scheduling (`RenderOptions.schedule`):
 *   - "clip" (default): each clip is one source over its whole range — what the engine means to do.
 *   - "app-chunks" (`--source app-proxy` only): the app's per-fragment scheduling, including its
 *     one-frame slip on chunks scheduled after their clip started (`schedulePlays`). It exists so
 *     the app-proxy render can be null-tested against an app export; it is a bug, not a feature.
 */

import type { Keyframe, MixTimeline, MixClip } from "../mixdown.js";

export const SAMPLE_RATE = 48000;
const BLOCK = 128;

/** 9185/24540 `c$`: snap a time to 1/1024 of a frame, then ceil/floor. */
export function snapFrames(t: number, f: (x: number) => number, sr = SAMPLE_RATE): number {
  return f(Math.round(t * sr * 1024) / 1024);
}

/** JS Math.round (half up) — what the engine uses for event frames. */
const jsRound = Math.round;

interface ParamEvent {
  type: "set" | "ramp";
  time: number;
  startFrame: number;
  endFrame: number;
  startValue: number;
  endValue: number;
}

/** Port of the export engine's AudioParam (module 86307): event list + per-block values. */
export class AudioParam {
  value: number;
  private tl: ParamEvent[] = [];
  private cur = -1;
  private qstart = -1;
  private remain = 0;
  private sched: { kind: "set" } | { kind: "ramp"; grow: number } | null = null;

  constructor(defaultValue = 1, private sr = SAMPLE_RATE) {
    this.value = defaultValue;
  }

  private insert(ev: ParamEvent): number {
    const s = this.tl;
    if (s.length === 0 || s[s.length - 1].time < ev.time) {
      s.push(ev);
      return s.length - 1;
    }
    let n = 0;
    let rep = 0;
    for (; n < s.length; n++) {
      if (s[n].time === ev.time && s[n].type === ev.type) {
        rep = 1;
        break;
      }
      if (ev.time < s[n].time) break;
    }
    s.splice(n, rep, ev);
    return n;
  }

  cancelScheduledValues(t: number): void {
    t = Math.max(0, t);
    this.tl = this.tl.filter((e) => e.time < t);
    const last = this.tl[this.tl.length - 1];
    if (last && last.type === "set") last.endFrame = Infinity;
    const e = this.tl.length - 1;
    if (e <= this.cur) {
      this.cur = e;
      this.remain = 0;
    }
  }

  setValueAtTime(v: number, t: number): void {
    t = Math.max(0, t);
    const f = jsRound(t * this.sr);
    const ev: ParamEvent = { type: "set", time: t, startFrame: f, endFrame: Infinity, startValue: v, endValue: v };
    const n = this.insert(ev);
    const tl = this.tl;
    if (n - 1 >= 0 && tl[n - 1].type === "set") tl[n - 1].endFrame = ev.startFrame;
    if (n + 1 < tl.length) {
      if (tl[n + 1].type === "ramp") {
        tl[n + 1].startFrame = ev.startFrame;
        tl[n + 1].startValue = ev.startValue;
      }
      ev.endFrame = tl[n + 1].startFrame;
    }
    if (n <= this.cur) {
      this.cur = n;
      this.remain = 0;
    }
  }

  linearRampToValueAtTime(v: number, t: number): void {
    t = Math.max(0, t);
    const ev: ParamEvent = { type: "ramp", time: t, startFrame: 0, endFrame: jsRound(t * this.sr), startValue: this.value, endValue: v };
    const n = this.insert(ev);
    const tl = this.tl;
    if (n - 1 >= 0) {
      const p = tl[n - 1];
      if (p.type === "set") {
        ev.startFrame = p.startFrame;
        ev.startValue = p.startValue;
        p.endFrame = ev.startFrame;
      } else {
        ev.startFrame = p.endFrame;
        ev.startValue = p.endValue;
      }
    }
    if (n + 1 < tl.length && tl[n + 1].type === "ramp") {
      tl[n + 1].startFrame = ev.endFrame;
      tl[n + 1].startValue = ev.endValue;
    }
    if (n <= this.cur) {
      this.cur = n;
      this.remain = 0;
    }
  }

  /** Values for the block starting at frame s (dspValuesForTimeRange). */
  block(s: number, out = new Float32Array(BLOCK)): Float32Array {
    const a = this.tl;
    let r = this.value;
    let o = 0;
    const e = out.length;
    const n = s + e;
    if (this.cur === -1) {
      const i = a[0].startFrame;
      if (n <= i) {
        out.fill(r);
        return out;
      }
      for (let k = 0; k < i - s; k++) out[o++] = r;
      this.cur = 0;
    }
    let h = this.qstart === s ? this.remain : 0;
    let l = this.sched;
    if (h === Infinity && this.cur + 1 !== a.length) h = a[this.cur + 1].startFrame - s;
    while (o < e && this.cur < a.length) {
      const ev = a[this.cur];
      const u = ev.startFrame;
      const c = ev.endFrame;
      if (c < s || u === c) {
        h = 0;
        this.cur++;
        continue;
      }
      if (h <= 0) {
        const t = Math.max(0, s - u);
        if (ev.type === "set") {
          r = ev.startValue;
          l = { kind: "set" };
        } else {
          const g = (ev.endValue - ev.startValue) / (ev.endFrame - ev.startFrame);
          if (g) {
            r = ev.startValue + t * g;
            l = { kind: "ramp", grow: g };
          } else {
            r = ev.startValue;
            l = { kind: "set" };
          }
        }
        h = c - u - t;
      }
      const p = Math.min(e - o, h);
      if (l?.kind !== "ramp") {
        for (let k = 0; k < p; k++) out[o++] = r;
      } else {
        const g = l.grow;
        for (let k = 0; k < p; k++) {
          out[o++] = r;
          r += g;
        }
      }
      h -= p;
      if (h === 0) this.cur++;
    }
    while (o < e) out[o++] = r;
    this.value = r;
    this.sched = l;
    this.remain = h;
    this.qstart = n;
    return out;
  }
}

/** Where a clip lands, in frames. */
export interface PlacedClip {
  clip: MixClip;
  /** first output frame */
  S: number;
  /** first media frame */
  M: number;
  /** frame count */
  L: number;
}

export function placeClip(c: MixClip, sr = SAMPLE_RATE): PlacedClip {
  return {
    clip: c,
    S: snapFrames(c.offset, Math.ceil, sr),
    M: snapFrames(c.mediaOffset, Math.ceil, sr),
    L: snapFrames(c.duration * c.speed, Math.floor, sr),
  };
}

/** One media chunk: an MTS fragment (app-proxy), or the whole original file (one chunk). */
export interface ChunkInfo {
  /** media seconds */
  start: number;
  /** seconds */
  duration: number;
}

/** Decoded media, chunk by chunk: the original file as one chunk, or the app's proxy fragments. */
export interface MediaSource {
  chunks(assetGuid: string): ChunkInfo[];
  /** frames [from, from+count) of chunk i; zeros past its end */
  readChunk(assetGuid: string, i: number, from: number, count: number): Promise<Float32Array>;
}

/** One `AudioBufferSourceNode.start` the clip's TimelineAudioSource makes. */
export interface ChunkPlay {
  chunk: number;
  /** output frame where it starts */
  when: number;
  /** frame range in the chunk buffer */
  from: number;
  to: number;
}

/**
 * Export prefetch window, seconds. The app constructs the offline timeline with
 * prefetchSeconds = max(loader.decodeChunkSeconds, 2 × buffer) (58743.js `yS`); the export worker's
 * loader (chunk 6416) is not in the reference, and 30 s is the value whose consequences match the
 * app's export sample for sample (docs/wav-export.md → "Late chunks").
 */
export const EXPORT_PREFETCH_SECONDS = 30;
/** The export loop's step: lcm(blockSize 128, 48000) frames = 1 s (58743.js `b`, 7065.js `U`). */
export const EXPORT_LOOP_FRAMES = 48000;

/**
 * Port of TimelineAudioSource.play (2565.js class `j`) + WebAudioTimeline.scheduleClip
 * (31836.js) as the export loop drives it: every clip plays at t = 0, and a clip with chunks
 * beyond its prefetch window is re-played after every loop step until all are scheduled.
 * A chunk scheduled after the clip has started is placed from the clip's position *then*
 * (ceil of a re-derived media frame), which slips it one frame early when the clip's timeline
 * and media offsets have different fractional frame parts. That slip is in the app's output.
 */
export function schedulePlays(c: MixClip, chunks: ChunkInfo[], opt: { sr?: number; prefetch?: number; step?: number } = {}): ChunkPlay[] {
  const sr = opt.sr ?? SAMPLE_RATE;
  const P = opt.prefetch ?? EXPORT_PREFETCH_SECONDS;
  const step = (opt.step ?? EXPORT_LOOP_FRAMES) / sr;
  const EPS = 1 / 44100;
  const n = c.speed; // × timeline playbackRate (1)
  const plays: ChunkPlay[] = [];
  const done = new Set<number>();
  const durS = c.duration;
  for (let k = 0; ; k++) {
    const now = k * step;
    // scheduleClip (31836.js): Tm(d, 0) = strictly before now
    const d = c.offset - now;
    let l: number, u: number, co: number;
    if (d < 0 && !(d - 0 < EPS && d - 0 > -EPS)) {
      l = c.mediaOffset - d * c.speed;
      u = durS + d;
      co = 0;
    } else {
      l = c.mediaOffset;
      u = durS;
      co = d / 1;
    }
    if (u <= 0 || (u < EPS && u > -EPS)) break; // t7(u, 0): nothing left
    u *= c.speed;
    // getAudioChunks
    let partial = co + u > P && !(co + u - P < EPS && co + u - P > -EPS);
    if (co >= P || (co - P < EPS && co - P > -EPS)) continue;
    const span = Math.min(u, P);
    const list: number[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const s0 = chunks[i].start;
      if (s0 < l + span && s0 + chunks[i].duration > l) list.push(i);
    }
    if (partial && list.length > 0) {
      const last = chunks[list[list.length - 1]];
      const end = last.start + last.duration;
      if (end >= l + u || (end - (l + u) < EPS && end - (l + u) > -EPS)) partial = false;
    }
    for (const i of list) {
      if (done.has(i)) continue;
      done.add(i);
      const ch = chunks[i];
      const t = snapFrames(l / n, Math.ceil, sr);
      const s = snapFrames(ch.start / n, Math.floor, sr);
      const o = snapFrames(now + co, Math.ceil, sr);
      const r = Math.max(0, t - s);
      const when = o + s - t + r;
      const cl = snapFrames(u / n, Math.floor, sr);
      const h = snapFrames((ch.start + ch.duration) / n, Math.floor, sr) - s;
      const end = Math.min(t - s + cl, h);
      if (r >= end) continue;
      plays.push({ chunk: i, when, from: Math.floor(r * n), to: end === h ? Math.floor(ch.duration * sr) : Math.floor(end * n) });
    }
    if (!partial) break;
  }
  return plays;
}

/**
 * One play for the whole clip (the default): media frames [M, M+L) at output frame S, read from
 * a single-chunk MediaSource (the original file). Frames outside the media read as zeros.
 */
export function clipPlays(c: MixClip, chunks: ChunkInfo[], sr = SAMPLE_RATE): ChunkPlay[] {
  if (chunks.length !== 1) throw new Error(`clip-level playback wants one chunk per asset (the original file), got ${chunks.length} for ${c.assetGuid}`);
  const p = placeClip(c, sr);
  if (p.L <= 0) return [];
  return [{ chunk: 0, when: p.S, from: p.M, to: p.M + p.L }];
}

/** int16 → float exactly as Chromium's decodeAudioData does it (asymmetric). */
export function s16ToFloat(v: number): number {
  return v > 0 ? Math.fround(v / 32767) : Math.fround(v / 32768);
}

/** float → int16 as ffmpeg's swresample flt→s16 does it: lrintf(x·32768), clipped. */
export function floatToS16(x: number): number {
  const y = Math.fround(x * 32768);
  let r = Math.round(y);
  if (r - y === 0.5 && r % 2 !== 0) r -= 1; // ties to even (lrintf, default rounding mode)
  return r > 32767 ? 32767 : r < -32768 ? -32768 : r;
}

export interface RenderOptions {
  /** output frame range [f0, f1); default the whole composition */
  f0?: number;
  f1?: number;
  /** frames per render window (memory only, does not change output) */
  window?: number;
  onWindow?: (pcm: Int16Array, f0: number, f1: number) => void | Promise<void>;
  sr?: number;
  prefetch?: number;
  /** "clip" (default): one source per clip. "app-chunks": the app's per-fragment scheduling and its slip. */
  schedule?: "clip" | "app-chunks";
}

export function totalFrames(tl: MixTimeline, sr = SAMPLE_RATE): number {
  return Math.ceil(tl.duration * sr);
}

interface ClipPlan {
  clip: MixClip;
  plays: ChunkPlay[];
  lo: number;
  hi: number;
  /** its curves, then its fades, over [lo, hi): made when it is first heard */
  envs?: { lo: number; v: Float32Array }[];
}

/** What one volume curve of a clip multiplies output frames [lo, hi) by (null = no curve: gain 1, an exact copy). */
function envelopeRange(c: MixClip, keyframes: readonly Keyframe[], lo: number, hi: number, sr = SAMPLE_RATE): { lo: number; v: Float32Array } | null {
  if (keyframes.length === 0) return null;
  const P = new AudioParam(1, sr);
  P.cancelScheduledValues(0);
  P.setValueAtTime(keyframes[0].value, 0);
  for (const k of keyframes) P.linearRampToValueAtTime(k.value, (k.offset - c.mediaOffset) / c.speed + c.offset);
  const B0 = Math.floor(lo / BLOCK) * BLOCK;
  const nb = Math.ceil((hi - B0) / BLOCK);
  const all = new Float32Array(nb * BLOCK);
  const blk = new Float32Array(BLOCK);
  for (let q = 0; q < nb; q++) all.set(P.block(B0 + q * BLOCK, blk), q * BLOCK);
  return { lo, v: all.subarray(lo - B0, hi - B0) };
}

/**
 * Render [f0, f1) and hand each window to onWindow as int16. Returns the frame count.
 * Per clip: its chunk plays sum into the clip, × clip gain, × each curve, × the fade envelope; clips sum into
 * the track, × track gain; tracks sum into the mix — float32, in the engine's graph order.
 */
export async function renderMix(tl: MixTimeline, media: MediaSource, opt: RenderOptions = {}): Promise<number> {
  const sr = opt.sr ?? SAMPLE_RATE;
  if (tl.masterGain !== 1 || tl.groupGain !== 1) {
    throw new Error(`export-wav: composition/script gain ${tl.masterGain}/${tl.groupGain} ≠ 1 is not ported (docs/wav-export.md → "Not ported")`);
  }
  const total = totalFrames(tl, sr);
  const f0 = Math.max(0, opt.f0 ?? 0);
  const f1 = Math.min(total, opt.f1 ?? total);
  const W = opt.window ?? sr * 30;
  const chunked = (opt.schedule ?? "clip") === "app-chunks";
  const tracks = tl.tracks.map((t) => ({
    gain: Math.fround(t.gain),
    plans: t.clips
      .map((c): ClipPlan => {
        const plays = chunked ? schedulePlays(c, media.chunks(c.assetGuid), { sr, prefetch: opt.prefetch }) : clipPlays(c, media.chunks(c.assetGuid), sr);
        const lo = Math.min(...plays.map((p) => p.when));
        const hi = Math.max(...plays.map((p) => p.when + p.to - p.from));
        return { clip: c, plays, lo, hi };
      })
      .filter((p) => p.plays.length > 0),
  }));
  const mix = new Float32Array(W);
  const buf = new Float32Array(W);
  const cb = new Float32Array(W);
  for (let w0 = f0; w0 < f1; w0 += W) {
    const w1 = Math.min(f1, w0 + W);
    const n = w1 - w0;
    mix.fill(0, 0, n);
    for (const tr of tracks) {
      buf.fill(0, 0, n);
      for (const p of tr.plans) {
        const a = Math.max(p.lo, w0);
        const b = Math.min(p.hi, w1);
        if (b <= a) {
          if (p.hi <= w0) p.envs = undefined;
          continue;
        }
        cb.fill(0, 0, b - a);
        for (const pl of p.plays) {
          const pa = Math.max(pl.when, a);
          const pb = Math.min(pl.when + pl.to - pl.from, b);
          if (pb <= pa) continue;
          const x = await media.readChunk(p.clip.assetGuid, pl.chunk, pl.from + (pa - pl.when), pb - pa);
          for (let k = 0; k < pb - pa; k++) cb[pa - a + k] += x[k];
        }
        const g = Math.fround(p.clip.gain);
        const envs = (p.envs ??= [...(p.clip.curves ?? []), p.clip.keyframes].flatMap((k) => envelopeRange(p.clip, k, p.lo, p.hi, sr) ?? []));
        for (let k = 0; k < b - a; k++) {
          let v = cb[k];
          if (g !== 1) v = Math.fround(v * g);
          for (const env of envs) v = Math.fround(v * env.v[a + k - env.lo]);
          buf[a - w0 + k] += v;
        }
      }
      if (tr.gain !== 1) for (let k = 0; k < n; k++) buf[k] = Math.fround(buf[k] * tr.gain);
      for (let k = 0; k < n; k++) mix[k] += buf[k];
    }
    const pcm = new Int16Array(n);
    for (let k = 0; k < n; k++) pcm[k] = floatToS16(mix[k]);
    await opt.onWindow?.(pcm, w0, w1);
  }
  return f1 - f0;
}

/**
 * The WAV header the app's ffmpeg (Lavf60.3.100) writes: fmt, then LIST/INFO with INAM
 * (composition name), ISFT, ITCH ("Descript"), then data. The app-proxy render keeps the app's
 * values so its file is byte-comparable with an app export; the default render names itself.
 */
export function wavHeader(dataBytes: number, title: string, sr = SAMPLE_RATE, software = "Lavf60.3.100", encodedBy = "Descript"): Buffer {
  const chunk = (id: string, body: Buffer) => {
    const pad = body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
    const h = Buffer.alloc(8);
    h.write(id, 0, "ascii");
    h.writeUInt32LE(body.length, 4);
    return Buffer.concat([h, body, pad]);
  };
  const z = (s: string) => Buffer.concat([Buffer.from(s, "utf8"), Buffer.alloc(1)]);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // mono
  fmt.writeUInt32LE(sr, 4);
  fmt.writeUInt32LE(sr * 2, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const info = Buffer.concat([Buffer.from("INFO", "ascii"), chunk("INAM", z(title)), chunk("ISFT", z(software)), chunk("ITCH", z(encodedBy))]);
  const head = Buffer.concat([chunk("fmt ", fmt), chunk("LIST", info)]);
  const dh = Buffer.alloc(8);
  dh.write("data", 0, "ascii");
  dh.writeUInt32LE(dataBytes, 4);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(4 + head.length + 8 + dataBytes + (dataBytes & 1), 4);
  riff.write("WAVE", 8, "ascii");
  return Buffer.concat([riff, head, dh]);
}
