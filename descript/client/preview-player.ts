/**
 * preview-player.ts — the Web Audio adapter for the client preview mixer.
 *
 * The untestable boundary (no unit test — it wires AudioContext nodes). Holds NO
 * schedule logic: PreviewPlayer takes a PreviewSchedule (built by the pure
 * preview-schedule.ts) plus a decoded-buffer map and schedules AudioBufferSource
 * nodes. PreviewBufferCache fetches /audition?track=i per lane, decodes to
 * AudioBuffers, and keeps a small per-edit-site LRU.
 *
 * Browser-clean: no node imports (the esbuild bundle is the gate). Every fetch is
 * a READ (/audition) — preview persists nothing.
 */

import type { PreviewSchedule, PreviewNode } from "./preview-schedule.js";
import { u } from "./mount.js";
import { RENDER_SR } from "./reality-schedule.js";

// Equal-power ramp curve (cos/sin) — de-clicks a hard start/stop, matching the
// server's concatWithXfade cos/sin join. Sampled to a small curve for setValueCurve.
function equalPowerCurve(from: number, to: number, n = 33): Float32Array {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    // True equal-power law (cos/sin amplitudes, powers sum to 1) — a cos²/sin²
    // blend would notch ~3 dB at the midpoint of a cut-join crossfade.
    c[i] = from * Math.cos((f * Math.PI) / 2) + to * Math.sin((f * Math.PI) / 2);
  }
  return c;
}

/** Scheduling lead-in play() adds to the context clock (audible start = currentTime +
 *  when + PLAY_LEAD_IN). Exported so the transport's head clock can anchor on the same
 *  instant the first sample actually sounds. */
export const PLAY_LEAD_IN = 0.02;

export class PreviewPlayer {
  private ctx: AudioContext;
  private live: { src: AudioBufferSourceNode; gain: GainNode }[] = [];

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
  }

  /** Schedule + start every node. buffers: bufferKey → decoded AudioBuffer. Gives the context time its first
   *  sample sounds at: read afterwards, the clock can have gone on. */
  play(schedule: PreviewSchedule, buffers: Map<string, AudioBuffer>, when = 0): number {
    this.stop();
    const base = this.ctx.currentTime + Math.max(0, when) + PLAY_LEAD_IN; // small lead-in
    this.add(schedule, buffers, base);
    return base;
  }

  /** Put `schedule` behind what is playing, its first sample at context time `at`. What is playing is left to
   *  run out: a window started over the one before it cuts off that one's end. */
  follow(schedule: PreviewSchedule, buffers: Map<string, AudioBuffer>, at: number): void {
    this.add(schedule, buffers, at);
  }

  private add(schedule: PreviewSchedule, buffers: Map<string, AudioBuffer>, base: number): void {
    for (const node of schedule.nodes) {
      const buf = buffers.get(node.bufferKey);
      if (!buf) continue; // a missing lane just drops out (per-region fallback upstream)
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = node.playbackRate;
      const gain = this.ctx.createGain();
      src.connect(gain).connect(this.ctx.destination);
      this.applyGain(gain, node, base);
      const t0 = base + node.destTime;
      // src.start(when, offset, duration): offset/duration are SOURCE-buffer seconds.
      try {
        src.start(t0, Math.max(0, node.srcOffset), Math.max(0, node.dur));
      } catch {
        continue; // offset past buffer end etc. — skip this node
      }
      const one = { src, gain };
      this.live.push(one);
      src.onended = () => { src.disconnect(); gain.disconnect(); this.live = this.live.filter((l) => l !== one); };
    }
  }

  /** Wire a node's gain param: static gain, optional redact envelope, optional xfades. */
  private applyGain(gain: GainNode, node: PreviewNode, base: number): void {
    const p = gain.gain;
    const t0 = base + node.destTime;
    const outSpan = node.dur / node.playbackRate;
    if (node.gainEnvelope && node.gainEnvelope.length > 0) {
      // Envelope multipliers fold onto the static mix gain. Equal-power ramps between points.
      let prev: { t: number; v: number } | null = null;
      for (const pt of node.gainEnvelope) {
        const at = t0 + pt.t;
        const val = node.gain * pt.v;
        if (prev == null) {
          p.setValueAtTime(val, at);
        } else {
          const from = node.gain * prev.v;
          if (Math.abs(pt.t - prev.t) < 1e-6) p.setValueAtTime(val, at);
          else p.setValueCurveAtTime(equalPowerCurve(from, val), t0 + prev.t, pt.t - prev.t);
        }
        prev = pt;
      }
      return;
    }
    // No envelope: static gain with optional equal-power xfade in/out at cut joins.
    if (node.xfadeIn > 0) {
      const w = Math.min(node.xfadeIn, outSpan);
      p.setValueAtTime(0, t0);
      p.setValueCurveAtTime(equalPowerCurve(0, node.gain), t0, w);
    } else {
      p.setValueAtTime(node.gain, t0);
    }
    if (node.xfadeOut > 0) {
      const w = Math.min(node.xfadeOut, outSpan);
      p.setValueCurveAtTime(equalPowerCurve(node.gain, 0), t0 + outSpan - w, w);
    }
  }

  /** Stop all live sources and disconnect — no residency between auditions. */
  stop(): void {
    for (const { src, gain } of this.live) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
        gain.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    this.live = [];
  }
}

/** Where the bytes of recorded pages are kept between tabs (client/audio-store.ts). */
export interface KeptAudio {
  /** the page's name, or null for one that is not kept */
  key(ref: string, trackIdx: number, s0: number): string | null;
  get(key: string): Promise<ArrayBuffer | null>;
  put(key: string, bytes: ArrayBuffer): Promise<boolean>;
}
/** A request that has brought nothing for this long is given up, so the next try gets a new line. */
const GIVE_UP_MS = 90_000;
/** The length of the server's WAV for a window: a shorter one is not the whole page. */
const wavBytes = (s0: number, s1: number): number => 44 + 2 * (Math.floor(s1 * RENDER_SR) - Math.floor(s0 * RENDER_SR));

/** bufferKey → decoded lanes for one edit site's window. */
type SiteBuffers = Map<number, AudioBuffer>;

/**
 * Per-edit-site LRU of decoded per-track windows. decodeAudioData resamples the
 * 16 kHz WAV to the context rate (44.1/48 kHz), so a site is ~3.5-4.6 MB (10s ×
 * 2 tracks × ctx-rate f32); cap 8 sites → ~30-40 MB, still far under any budget.
 * The same edit row reuses its buffers across
 * A/B variants (the variant is a schedule change, not a refetch).
 */
export class PreviewBufferCache {
  private ctx: AudioContext;
  private cap: number;
  private sites = new Map<string, SiteBuffers>(); // insertion order = LRU order
  /** what is on its way: a play that needs a page the fetch-ahead asked for waits for that one */
  private coming = new Map<string, Promise<SiteBuffers>>();
  /** the same, for one lane's bytes: the fill (client/audio-fill.ts) fetches without decoding */
  private lanes = new Map<string, Promise<ArrayBuffer>>();
  private fetchFn: typeof fetch;
  private kept: KeptAudio | undefined;

  // Default fetchFn wraps the global fetch in an arrow so it keeps its window binding —
  // storing the bare `fetch` and calling `this.fetchFn(...)` would invoke it with the wrong
  // receiver ("Illegal invocation" in browsers). A test may pass its own fetchFn.
  constructor(ctx: AudioContext, cap = 8, fetchFn: typeof fetch = (...a: Parameters<typeof fetch>) => fetch(...a), kept?: KeptAudio) {
    this.ctx = ctx;
    this.cap = cap;
    this.fetchFn = fetchFn;
    this.kept = kept;
  }

  key(ref: string, siteId: string): string {
    return `${ref}::${siteId}`;
  }

  /** True if (ref, siteId) is already decoded — no fetch, no LRU touch. */
  has(ref: string, siteId: string): boolean {
    return this.sites.has(this.key(ref, siteId));
  }

  /**
   * Ensure the decoded lane set for [s0,s1] at (ref, siteId). Fetches every lane
   * in parallel; on decode failure of the whole set, throws so the caller drops
   * the mixer for that region (per-region fallback). Returns trackIdx → AudioBuffer.
   */
  async ensure(ref: string, siteId: string, s0: number, s1: number, trackCount: number, opts?: { raw?: boolean }): Promise<SiteBuffers> {
    const k = this.key(ref, siteId);
    const hit = this.sites.get(k);
    if (hit) {
      // LRU touch: move to most-recent.
      this.sites.delete(k);
      this.sites.set(k, hit);
      return hit;
    }
    const asked = this.coming.get(k);
    if (asked) return asked;
    const p = this.load(k, ref, s0, s1, trackCount, opts).finally(() => this.coming.delete(k));
    this.coming.set(k, p);
    return p;
  }

  private async load(k: string, ref: string, s0: number, s1: number, trackCount: number, opts?: { raw?: boolean }): Promise<SiteBuffers> {
    const lanes = await Promise.all(
      Array.from({ length: trackCount }, (_, i) => this.fetchLane(ref, i, s0, s1, opts?.raw)),
    );
    const set: SiteBuffers = new Map();
    lanes.forEach((buf, i) => {
      if (buf) set.set(i, buf);
    });
    if (set.size === 0) throw new Error(`preview: no lanes decoded for ${k}`);
    // A lane that did not come is asked for again next time, or a dropped request mutes a speaker for good.
    if (set.size === trackCount) {
      this.sites.set(k, set);
      this.evict();
    }
    return set;
  }

  /** One lane's WAV: kept from before, or downloaded and then kept. Rejects when the line or the server failed. */
  bytes(ref: string, trackIdx: number, s0: number, s1: number, raw?: boolean): Promise<ArrayBuffer> {
    const qs = new URLSearchParams({ s0: String(s0), s1: String(s1), track: String(trackIdx) });
    if (raw) qs.set("raw", "1"); // raw FILE audio (immutable pages) — the reality path; A/B preview stays scene-rendered
    if (ref) qs.set("ref", ref);
    const url = u(`/audition?${qs.toString()}`), asked = this.lanes.get(url);
    if (asked) return asked;
    const key = raw ? (this.kept?.key(ref, trackIdx, s0) ?? null) : null;
    const p = this.download(url, key, wavBytes(s0, s1)).finally(() => this.lanes.delete(url));
    this.lanes.set(url, p);
    return p;
  }

  private async download(url: string, key: string | null, whole: number): Promise<ArrayBuffer> {
    const had = key && await this.kept?.get(key);
    if (had) return had;
    const resp = await this.fetchFn(url, { signal: AbortSignal.timeout(GIVE_UP_MS) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const bytes = await resp.arrayBuffer();
    if (key && bytes.byteLength === whole) void this.kept?.put(key, bytes);
    return bytes;
  }

  private async fetchLane(ref: string, trackIdx: number, s0: number, s1: number, raw?: boolean): Promise<AudioBuffer | null> {
    try {
      // decodeAudioData on a self-contained WAV byte-slab. A copy: it empties what it is given.
      return await this.ctx.decodeAudioData((await this.bytes(ref, trackIdx, s0, s1, raw)).slice(0));
    } catch {
      return null; // decode/network failure → lane drops out
    }
  }

  private evict(): void {
    while (this.sites.size > this.cap) {
      const oldest = this.sites.keys().next().value;
      if (oldest === undefined) break;
      this.sites.delete(oldest);
    }
  }

  clear(): void {
    this.sites.clear();
  }
}
