/**
 * reality-render.ts — C-rate-A: render a client schedule to a WAV blob, locally
 * (Handoff C: rate ≠ 1 without the server).
 *
 * The rate≠1 listening path keeps the EXISTING element player (its time-stretch is
 * the browser's native pitch-preserving `preservesPitch` — Web Audio playbackRate
 * would pitch-shift), but the element is fed a LOCAL render of the same schedule
 * the rate-1 client path plays: OfflineAudioContext at the server's render grid →
 * 16-bit WAV → object URL. The /audio runtime dependency disappears; rate≠1
 * windows derive from the same local doc as everything else. This is the Gate 2
 * harness's render, productionized — the PCM parity proof covers exactly this
 * pipeline.
 *
 * Browser-clean: no node imports (the esbuild bundle is the gate).
 */

import type { PreviewSchedule } from "./preview-schedule.js";
import { PreviewPlayer, PLAY_LEAD_IN } from "./preview-player.js";
import { RENDER_SR } from "./reality-schedule.js";
import { deadStretches } from "../lib/audio/room-fill.js";
import { layRoom, roomUnder, type GapSpan } from "./room-under.js";

/** Mono 16-bit PCM WAV encode (the browser twin of lib/audio encodeWav16). */
export function encodeWavBlob(samples: Float32Array, sr: number): Blob {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const ascii = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + n * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  ascii(36, "data");
  dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

/**
 * Render `schedule` through the REAL PreviewPlayer on an OfflineAudioContext at
 * the server's render rate. Buffers may be decoded at any rate
 * (AudioBufferSourceNode resamples). Cost ≈ tens of ms for a 60s window at 16k —
 * the same price the server paid per /audio render.
 *
 * This is the ONE render implementation: the Gate 2 harness
 * (test/reality/harness-entry.ts) imports it for the PCM-equivalence proof, so
 * the proof pins exactly the function the runtime element path plays.
 */
export async function renderSchedulePcm(schedule: PreviewSchedule, buffers: Map<string, AudioBuffer>, sr = RENDER_SR): Promise<Float32Array> {
  const len = Math.max(1, Math.ceil((PLAY_LEAD_IN + schedule.duration + 0.05) * sr));
  const ctx = new OfflineAudioContext(1, len, sr);
  const player = new PreviewPlayer(ctx as unknown as AudioContext);
  player.play(schedule, buffers);
  const rendered = await ctx.startRendering();
  const ch = rendered.getChannelData(0);
  const base = Math.round(PLAY_LEAD_IN * sr);
  const m = Math.min(Math.round(schedule.duration * sr), ch.length - base);
  return ch.slice(base, base + Math.max(0, m));
}

/** renderSchedulePcm with the room under its pauses, as a 16-bit WAV blob — the element window payload. */
export async function renderScheduleWav(schedule: PreviewSchedule, buffers: Map<string, AudioBuffer>, gaps: readonly GapSpan[], sr = RENDER_SR): Promise<Blob> {
  const pcm = await renderSchedulePcm(schedule, buffers, sr);
  layRoom(pcm, roomUnder(pcm, gaps, sr));
  return encodeWavBlob(pcm, sr);
}

/** A window the server rendered (16-bit mono at RENDER_SR, a 44-byte header), with the room where it is dead. */
export async function roomInWav(wav: Blob): Promise<Blob> {
  const had = new Int16Array(await wav.arrayBuffer(), 44), gaps = deadStretches(had, RENDER_SR).map(([a, b]): GapSpan => [a / RENDER_SR, b / RENDER_SR]);
  if (gaps.length === 0) return wav;
  const pcm = new Float32Array(had.length);
  for (let i = 0; i < had.length; i++) pcm[i] = had[i] / 32767;
  layRoom(pcm, roomUnder(pcm, gaps, RENDER_SR));
  return encodeWavBlob(pcm, RENDER_SR);
}
