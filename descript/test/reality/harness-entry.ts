/**
 * harness-entry.ts — the Gate 2 browser harness.
 *
 * Bundled by esbuild at spec runtime (test/fst-reality-audio.spec.ts) and injected into
 * the fixture page with addScriptTag. Everything audible happens HERE, in the page, so
 * only a JSON verdict crosses the Playwright boundary:
 *
 *   oracle    — fetch /audio?comp&c0&c1, decodeAudioData → PCM A
 *   candidate — buildPreviewSchedule(input) rendered through the REAL PreviewPlayer on
 *               an OfflineAudioContext at the oracle's sample rate → PCM B
 *   verdict   — comparePcm(A, B) (test/reality/pcm-compare.ts)
 *
 * The candidate path is the production code path on purpose: the schedule builder and
 * the Web Audio wiring under test are the exact modules the transport will use. Red-test
 * mutations (shift / drop-xfade / mute) operate on the built schedule so the comparator's
 * defect sensitivity is itself under test.
 */

import { buildPreviewSchedule, type PreviewInput, type PreviewSchedule } from "../../client/preview-schedule.js";
import { renderSchedulePcm } from "../../client/reality-render.js";
import { comparePcm, type CompareVerdict } from "./pcm-compare.js";

/** One per-lane source fetch: bufferKey → /audition URL. */
export interface LaneFetch {
  bufferKey: string;
  url: string;
}

/** A red-test mutation applied to the BUILT schedule before rendering. */
export interface Mutation {
  /** shift every node on this bufferKey by `by` seconds (alignment red-test).
   *  bufferKey "__dominant__" resolves to the lane with the highest RMS, so the
   *  red-test provably displaces the energy the comparator listens to. */
  shift?: { bufferKey: string; by: number };
  /** zero the xfades on every node touching schedule time `atSec` ± 25ms (click red-test) */
  dropXfadeAt?: number;
  /** drop every node on this bufferKey (envelope red-test); "__dominant__" as above */
  muteLane?: string;
  /** shift the srcOffset of every node of ONE LANE by `by` seconds — the Handoff C
   *  "seq→raw mapping off by 50ms" red-test. Nodes group into lanes by bufferKey
   *  prefix up to the page marker (`ref:t@page` → `ref:t`), so a paged lane shifts
   *  as one unit. lane "__dominant__" resolves to the lane with the highest summed
   *  RMS across its page buffers. */
  shiftLaneSrc?: { lane: string; by: number };
}

export interface WindowJob {
  oracleUrl: string; // /audio?comp&c0&c1
  input: PreviewInput; // the schedule input (windowSlices srcOffsets are buffer-relative)
  lanes: LaneFetch[];
  seamTimes: number[]; // schedule-time cut-join centers for the click detector
  mutate?: Mutation;
}

async function decodeWav(bytes: ArrayBuffer, sr: number): Promise<AudioBuffer> {
  // A throwaway offline context at the target rate — decodeAudioData resamples to the
  // context rate; the WAVs are already 16k so this is a no-op passthrough.
  const ctx = new OfflineAudioContext(1, 1, sr);
  return ctx.decodeAudioData(bytes);
}

async function fetchPcm(url: string, sr: number): Promise<AudioBuffer> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch ${url} → ${r.status}`);
  return decodeWav(await r.arrayBuffer(), sr);
}

function laneRms(buf: AudioBuffer): number {
  const d = buf.getChannelData(0);
  let s = 0;
  for (let i = 0; i < d.length; i++) s += d[i] * d[i];
  return Math.sqrt(s / Math.max(1, d.length));
}

function dominantLane(buffers: Map<string, AudioBuffer>): string {
  let best = "";
  let bestRms = -1;
  for (const [k, b] of buffers) {
    const r = laneRms(b);
    if (r > bestRms) {
      bestRms = r;
      best = k;
    }
  }
  return best;
}

/** Lane id of a (possibly paged) bufferKey: `ref:t@page` → `ref:t`. */
const laneOf = (bufferKey: string): string => bufferKey.replace(/@\d+$/, "");

function dominantLaneGroup(buffers: Map<string, AudioBuffer>): string {
  const energy = new Map<string, number>();
  for (const [k, b] of buffers) {
    const d = b.getChannelData(0);
    let s = 0;
    for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    const lane = laneOf(k);
    energy.set(lane, (energy.get(lane) ?? 0) + s);
  }
  let best = "";
  let bestE = -1;
  for (const [lane, e] of energy) {
    if (e > bestE) {
      bestE = e;
      best = lane;
    }
  }
  return best;
}

function applyMutation(schedule: PreviewSchedule, m: Mutation | undefined, buffers: Map<string, AudioBuffer>): PreviewSchedule {
  if (!m) return schedule;
  const resolveKey = (k: string): string => (k === "__dominant__" ? dominantLane(buffers) : k);
  let nodes = schedule.nodes.map((n) => ({ ...n }));
  if (m.shiftLaneSrc) {
    const lane = m.shiftLaneSrc.lane === "__dominant__" ? dominantLaneGroup(buffers) : m.shiftLaneSrc.lane;
    for (const n of nodes) if (laneOf(n.bufferKey) === lane) n.srcOffset += m.shiftLaneSrc.by;
  }
  if (m.muteLane) {
    const mk = resolveKey(m.muteLane);
    nodes = nodes.filter((n) => n.bufferKey !== mk);
  }
  if (m.shift) {
    const sk = resolveKey(m.shift.bufferKey);
    for (const n of nodes) if (n.bufferKey === sk) n.destTime += m.shift.by;
  }
  if (m.dropXfadeAt != null) {
    const t = m.dropXfadeAt;
    for (const n of nodes) {
      const start = n.destTime;
      const end = n.destTime + n.dur / n.playbackRate;
      if (Math.abs(start - t) <= 0.025) n.xfadeIn = 0;
      if (Math.abs(end - t) <= 0.025) n.xfadeOut = 0;
    }
  }
  return { nodes, duration: schedule.duration };
}

export interface WindowResult extends CompareVerdict {
  oracleSec: number;
  candidateSec: number;
  scheduleDuration: number;
}

async function compareWindow(job: WindowJob, sr: number): Promise<WindowResult> {
  const [oracle, ...laneBufs] = await Promise.all([
    fetchPcm(job.oracleUrl, sr),
    ...job.lanes.map((l) => fetchPcm(l.url, sr)),
  ]);
  const buffers = new Map<string, AudioBuffer>();
  job.lanes.forEach((l, i) => buffers.set(l.bufferKey, laneBufs[i]));
  const schedule = applyMutation(buildPreviewSchedule(job.input), job.mutate, buffers);
  const b = await renderSchedulePcm(schedule, buffers, sr);
  const a = oracle.getChannelData(0);
  const verdict = comparePcm(a, b, { sr, scheduleDuration: schedule.duration, seamTimes: job.seamTimes });
  return { ...verdict, oracleSec: a.length / sr, candidateSec: b.length / sr, scheduleDuration: schedule.duration };
}

declare global {
  interface Window {
    __reality: { compareWindow: (job: WindowJob, sr: number) => Promise<WindowResult> };
  }
}

window.__reality = { compareWindow };
