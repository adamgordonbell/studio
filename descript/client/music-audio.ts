// client/music-audio.ts — the files the music is in, and playing them.
//
// In: a recording and how long it is; the nodes of client/music-schedule.ts. Out: its samples, and sound. Each
// file is fetched whole, once: a bed is a minute or so of one or two files. As coarse as all the editor plays
// (RENDER_SR), which is for placing music and not for judging its sound.
import { later, plus, type CompT } from "../lib/clock-types.js";
import type { MusicBed } from "../lib/fst/music-view.js";
import { apiBlob } from "./api.js";
import { musicNodes, type MusicNode } from "./music-schedule.js";
import { encodeWavBlob } from "./reality-render.js";
import { RENDER_SR } from "./reality-schedule.js";

export interface MusicFile {
  buffer: AudioBuffer;
  /** the loudest sample of each hundredth of a second */
  peaks: Float32Array;
}
/** `silent`: the server has no sound for it. */
export type MusicState = "loading" | "silent" | MusicFile;

const PEAK_HZ = 100;
/** ms — a failed file is asked for again after this. */
const AGAIN_MS = 4_000;
/** ms — what a play waits for its music at most. It comes in late then, and in its place. */
const WAIT_MS = 1_500;

function peaksOf(pcm: Float32Array, sr: number): Float32Array {
  const step = sr / PEAK_HZ, out = new Float32Array(Math.ceil(pcm.length / step));
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]), k = Math.floor(i / step); if (v > out[k]) out[k] = v; }
  return out;
}
/** The loudest there is in a stretch of the file (seconds). */
export function loudest(f: Pick<MusicFile, "peaks">, from: number, to: number): number {
  let m = 0;
  for (let k = Math.max(0, Math.floor(from * PEAK_HZ)), end = Math.min(f.peaks.length, Math.max(k + 1, Math.ceil(to * PEAK_HZ))); k < end; k++) if (f.peaks[k] > m) m = f.peaks[k];
  return m;
}

/** Sets a node's gain going, from context time `base`. A node whose start is past comes in where it has got to. */
function lay(ctx: BaseAudioContext, out: AudioNode, node: MusicNode, buffer: AudioBuffer, base: number): AudioBufferSourceNode | null {
  const late = Math.max(0, ctx.currentTime - (base + node.at)), dur = node.dur - late * node.rate;
  if (dur <= 0) return null;
  const src = ctx.createBufferSource(), gain = ctx.createGain();
  src.buffer = buffer; src.playbackRate.value = node.rate;
  src.connect(gain).connect(out);
  const from = node.at + late, line = node.gain, next = line.findIndex((p) => p.t > from), a = line[Math.max(0, next - 1)], b = line[next] ?? a;
  gain.gain.setValueAtTime(b.t > a.t ? a.v + ((from - a.t) / (b.t - a.t)) * (b.v - a.v) : a.v, base + from);
  for (const p of next < 0 ? [] : line.slice(next)) gain.gain.linearRampToValueAtTime(p.v, base + p.t);
  src.start(base + from, node.offset + late * node.rate, dur);
  return src;
}

export interface MusicAudio {
  /** what there is of a file; asks for it the first time */
  file(ref: string, seconds: number): MusicState;
  /** Settles when the files these beds need are here, or will not be soon. */
  ready(beds: readonly MusicBed[]): Promise<void>;
  /**
   * Set the beds of a window going. `from`: the composition time it starts at, `at`: when that sounds, and
   * `after`: how long after it an instant does. A bed is laid once, whole: one that sounds already goes on over
   * the join of two windows.
   */
  lay(ctx: AudioContext, beds: readonly MusicBed[], from: CompT, to: CompT, at: number, after: (t: CompT) => number): void;
  stop(): void;
  /** Heard or not, without stopping it. */
  hear(on: boolean): void;
  /** The window that starts at `from`, with its music. */
  mixed(wav: Blob, beds: readonly MusicBed[], from: CompT, after: (t: CompT) => number): Promise<Blob>;
}

export function createMusicAudio(o: { comp: () => string; onLoad: () => void }): MusicAudio {
  const files = new Map<string, { state: MusicState | "failed"; done: Promise<void>; at: number }>();
  let live: { sources: AudioBufferSourceNode[]; out: GainNode; beds: Set<string> } | null = null, heard = true;

  async function load(ref: string, seconds: number): Promise<MusicFile | "silent"> {
    const blob = await apiBlob("/audition", { comp: o.comp(), ref, track: 0, raw: "1", s0: 0, s1: seconds });
    const buffer = await new OfflineAudioContext(1, 1, RENDER_SR).decodeAudioData(await blob.arrayBuffer());
    const peaks = peaksOf(buffer.getChannelData(0), buffer.sampleRate);
    return peaks.some((v) => v > 1e-4) ? { buffer, peaks } : "silent";
  }
  function ask(ref: string, seconds: number) {
    const had = files.get(ref);
    if (had && !((had.state === "failed" || had.state === "silent") && Date.now() - had.at > AGAIN_MS)) return had;
    const one = { state: "loading" as MusicState | "failed", at: Date.now(), done: Promise.resolve() };
    one.done = load(ref, seconds).then((f) => { one.state = f; }, () => { one.state = "failed"; }).then(() => { one.at = Date.now(); o.onLoad(); });
    files.set(ref, one);
    return one;
  }
  const bufferOf = (ref: string): AudioBuffer | null => { const s = files.get(ref)?.state; return typeof s === "object" ? s.buffer : null; };
  const askAll = (beds: readonly MusicBed[]) => beds.flatMap((b) => b.layers).map((l) => ask(l.ref, l.media).done);

  function stop(): void {
    for (const s of live?.sources ?? []) { try { s.stop(); } catch { /* it never started */ } s.disconnect(); }
    live?.out.disconnect();
    live = null;
  }
  const wait = (beds: readonly MusicBed[]): Promise<void> => (beds.length ? Promise.race([Promise.all(askAll(beds)), new Promise((r) => { setTimeout(r, WAIT_MS); })]).then(() => {}) : Promise.resolve());

  return {
    file: (ref, seconds) => { const { state } = ask(ref, seconds); return state === "failed" ? "silent" : state; },
    ready: wait,
    lay(ctx, beds, from, to, at, after) {
      if (!live) {
        const out = ctx.createGain();
        out.gain.value = heard ? 1 : 0;
        out.connect(ctx.destination);
        live = { sources: [], out, beds: new Set() };
      }
      const mine = live;
      for (const bed of beds) {
        if (bed.end <= from || bed.start >= to || mine.beds.has(bed.id)) continue;
        mine.beds.add(bed.id);
        const first = later(bed.start, from), base = at + after(first);
        for (const n of musicNodes([bed], first, bed.end)) {
          const put = (): void => { const b = bufferOf(n.ref), src = b && live === mine && lay(ctx, mine.out, n, b, base); if (src) mine.sources.push(src); };
          if (bufferOf(n.ref)) put(); else void ask(n.ref, bed.layers.find((l) => l.ref === n.ref)?.media ?? 0).done.then(put);
        }
      }
    },
    stop,
    hear(on) { heard = on; live?.out.gain.setTargetAtTime(on ? 1 : 0, live.out.context.currentTime, 0.01); },
    async mixed(wav, beds, from, after) {
      const had = new Int16Array(await wav.arrayBuffer(), 44), to = plus(from, had.length / RENDER_SR), here = beds.filter((b) => b.end > from && b.start < to);
      if (!here.length) return wav;
      await wait(here);
      const ctx = new OfflineAudioContext(1, had.length, RENDER_SR);
      for (const bed of here) {
        const first = later(bed.start, from);
        for (const n of musicNodes([bed], first, later(first, to))) { const b = bufferOf(n.ref); if (b) lay(ctx, ctx.destination, n, b, after(first)); }
      }
      const pcm = (await ctx.startRendering()).getChannelData(0);
      for (let i = 0; i < had.length; i++) pcm[i] += had[i] / 32767;
      return encodeWavBlob(pcm, RENDER_SR);
    },
  };
}
