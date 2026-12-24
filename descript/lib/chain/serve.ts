/**
 * lib/chain/serve.ts — the /chain/<episode> request handler.
 *
 * A stacked, time-synced player over every stage of an episode's audio chain:
 * one lane per (stage, speaker), newest at the top, all sharing one playhead.
 * The point is to locate a defect BY EAR rather than by measurement — play a
 * word at `source`, step down a lane at a time, and the stage where it changes
 * is the stage that introduced it. One episode's open question (is the clipped word a
 * gate cut, an edit cut, or a bad alignment?) is one minute of listening here
 * and was otherwise going to need a raw-audio forced aligner to settle.
 *
 * Mounted as its own module so fst-serve.ts takes a four-line diff: this owns
 * every /chain route and shares nothing with the editor's state.
 *
 * TWO AUDIO PATHS, ON PURPOSE:
 *   - peaks come from the shared 16 kHz PCM cache (fast byte-range reads, and
 *     the waveform only needs shape)
 *   - audition transcodes the requested window with ffmpeg at full rate,
 *     because 16 kHz is nowhere near enough to judge what Adobe did to a voice.
 * A cold lane needs a one-time full decode for its peaks; rather than block a
 * request for tens of seconds, the peaks route reports `decoding` and the client
 * polls. Audio does NOT wait for that — ffmpeg seeks the original file directly,
 * so a lane is audible immediately even while its waveform is still building.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  PEAKS_CACHE_SR,
  cachedPcmIfReady,
  decodeToCachedPcm,
  peaksFromPcm,
  readMixWindow,
  type PeakMode,
} from "../audio/wav-peaks.js";
import { spectroFromArray, SPECTRO_MAX_TIME_BINS, SPECTRO_MAX_BANDS } from "../audio/spectro.js";
import { asCurrent, readTrackLabelsByName, labelsDirFor, type TileLabel } from "../labels.js";
import { resolveProject } from "../doc-helpers.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import { asTrackName } from "../id-types.js";
import { loadChain, type ChainManifest } from "./manifest.js";
import { renderChainHtml } from "./page.js";

const execFileAsync = promisify(execFile);

/** Audition rate. Above the 16 kHz peak cache — timbre is the thing being judged. */
const AUDITION_SR = 44100;

/** A window longer than this is a mistake (a whole-file request would OOM). */
const MAX_WINDOW_S = 120;

type Send = (contentType: string, body: string | Buffer) => void;

/**
 * Supplies the loaded Descript document for a project id, or null when the
 * server has a different project open. Injected rather than imported so this
 * module keeps sharing no state with the editor: the chain view works without
 * it (waveforms and audio need no transcript), and simply has no word strip.
 */
export type DocProvider = (projectId: string) => unknown | null;

/** The open document, resolved once per document object (a label lookup per lane request). */
const resolved = new WeakMap<object, ResolvedProject>();
const projectOf = (doc: unknown): ResolvedProject => {
  let p = resolved.get(doc as object);
  if (!p) resolved.set(doc as object, (p = resolveProject(doc as DescriptDocument, { lazyWords: true })));
  return p;
};

interface AlignedWord {
  word: string;
  startTime: number;
  endTime: number;
  speaker?: { speakerId?: string };
}

/**
 * The episode's words on the SOURCE clock.
 *
 * A project holds several alignments — one per track plus a combined one — and
 * the combined one is both the longest and the only one whose speaker tags let a
 * word be attributed. Picking by length finds it without hardcoding a ref id.
 */
function wordsFromDoc(doc: unknown): Array<{ word: string; start: number; end: number; speaker: string }> {
  const d = doc as {
    mediaLibrary?: { mediaRefs?: Array<{ voiceover?: { metadata?: { alignment?: AlignedWord[] } } }> };
    voices?: Array<{ id: string; name?: string }>;
  };
  const alignments = (d.mediaLibrary?.mediaRefs ?? [])
    .map((r) => r.voiceover?.metadata?.alignment)
    .filter((a): a is AlignedWord[] => Array.isArray(a) && a.length > 0);
  if (!alignments.length) return [];
  const best = alignments.reduce((a, b) => (b.length > a.length ? b : a));
  const names = new Map((d.voices ?? []).map((v) => [v.id, v.name ?? "?"]));
  return best.map((w) => ({
    word: w.word,
    start: w.startTime,
    end: w.endTime,
    speaker: names.get(w.speaker?.speakerId ?? "") ?? "",
  }));
}

/** Cold decodes in flight, keyed by source path, so N pollers start one decode. */
const decoding = new Map<string, Promise<string>>();

/**
 * Cold-decode concurrency. A first visit wants every lane at once — nine
 * ffmpeg decodes of a 2.4-hour source, which saturates the CPU and lands ~5 GB
 * of cache in one burst. Two at a time keeps the machine usable and the lanes
 * fill in visibly from the top; audio never waits on any of it.
 */
const MAX_DECODES = 2;
let activeDecodes = 0;
const decodeQueue: Array<() => void> = [];

async function decodeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeDecodes >= MAX_DECODES) await new Promise<void>((r) => decodeQueue.push(r));
  activeDecodes++;
  try {
    return await run();
  } finally {
    activeDecodes--;
    decodeQueue.shift()?.();
  }
}

/** ffprobe durations, keyed by path — the files never change under us mid-session. */
const durations = new Map<string, number>();

async function durationOf(p: string): Promise<number> {
  const hit = durations.get(p);
  if (hit !== undefined) return hit;
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=nw=1:nk=1",
    p,
  ]);
  const d = parseFloat(stdout.trim()) || 0;
  durations.set(p, d);
  return d;
}

/**
 * A lane's true peak, as a linear amplitude. Cached per path.
 *
 * Needed because peaks alone don't tell you whether a lane is PLAYABLE. The
 * normalize stage writes float WAVs that legitimately exceed full scale (measured:
 * host 1.45, guest 6.05 — i.e. +3.2 and +15.6 dB), which float carries fine and
 * the gate resolves downstream. Web Audio's output does not: anything over ±1.0
 * clips at the destination however cleanly it was delivered. So the audio route
 * trims by exactly 1/peak — the minimum that makes the lane audible as recorded,
 * and nothing more.
 *
 * This is NOT level-matching, and the distinction matters for this view: the
 * trim is per-lane and constant for the whole episode, so every relative
 * loudness difference WITHIN a lane, and every difference between stages that
 * doesn't clip, survives untouched. Lanes that already fit (peak <= 1) get 1.0.
 *
 * Measured with ffmpeg astats on the ORIGINAL file, not on the 16 kHz PCM
 * cache. Reading the cache would have been free, but resampling to 16 kHz rings
 * at band edges and overshoots: it reported source/host at 1.11 when the file
 * actually peaks at 0.993, which would have quietly held an untrimmed lane down
 * by 0.9 dB. A fabricated 0.9 dB difference between two stages is precisely the
 * observation this view is supposed to support, so an approximation that
 * invents one is not usable here. The exact pass costs ~1.2 s per file, once.
 */
const peaks = new Map<string, Promise<number>>();

/**
 * Headroom below full scale. Small on purpose — it exists for inter-sample
 * overshoot after resampling in the browser, not to make room for a guess.
 */
const PEAK_SAFETY = 0.99;

function lanePeak(audioPath: string): Promise<number> {
  let job = peaks.get(audioPath);
  if (!job) {
    job = execFileAsync(
      "ffmpeg",
      ["-hide_banner", "-i", audioPath,
       "-af", "astats=measure_perchannel=none:measure_overall=Peak_level",
       "-f", "null", "-"],
      { maxBuffer: 1 << 24 },
    )
      // astats writes to stderr, and reports peak in dBFS.
      .then(({ stderr }) => {
        const m = /Peak level dB:\s*(-?[\d.]+|-inf)/.exec(stderr);
        if (!m || m[1] === "-inf") return 0;
        return Math.pow(10, parseFloat(m[1]) / 20);
      })
      .catch(() => 1); // unmeasurable → assume it fits, rather than muting a lane
    peaks.set(audioPath, job);
  }
  return job;
}

/** The gain to apply to a lane so it plays back unclipped. 1 when it already fits. */
async function laneTrim(audioPath: string): Promise<number> {
  const p = await lanePeak(audioPath);
  return p > PEAK_SAFETY ? PEAK_SAFETY / p : 1;
}

/** Start (or join) the one-time decode of a lane's PCM cache. */
function startDecode(p: string): Promise<string> {
  let job = decoding.get(p);
  if (!job) {
    job = decodeSlot(() => decodeToCachedPcm(p)).finally(() => decoding.delete(p));
    decoding.set(p, job);
  }
  return job;
}

function laneFor(m: ChainManifest, stage: string | null, speaker: string | null) {
  return m.stages
    .find((s) => s.stage === stage)
    ?.lanes.find((l) => l.speaker === speaker);
}

function fail(send: Send, status: string, detail: string): void {
  send("application/json", JSON.stringify({ error: status, detail }));
}

/**
 * Handle a /chain request. Returns false when the path isn't ours, so the
 * caller falls through to its own routing.
 */
export async function handleChain(url: URL, send: Send, getDoc?: DocProvider, mount = ""): Promise<boolean> {
  const m = /^\/chain\/(\d+)(\/[a-z]+)?$/.exec(url.pathname);
  if (!m) return false;
  const [, episode, sub] = m;

  let chain: ChainManifest;
  try {
    chain = loadChain(episode);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    if (!sub) {
      send("text/html", `<!doctype html><meta charset=utf-8>` +
        `<body style="font:14px/1.6 -apple-system,sans-serif;margin:3rem;max-width:44rem">` +
        `<h2>No audio chain for episode ${episode}</h2><pre>${detail}</pre>`);
    } else {
      fail(send, "no-manifest", detail);
    }
    return true;
  }

  // ── the page ──────────────────────────────────────────────────────────────
  if (!sub) {
    send("text/html", renderChainHtml(chain, mount));
    return true;
  }

  // ── manifest, with per-lane duration + cache readiness ─────────────────────
  if (sub === "/manifest") {
    const stages = await Promise.all(
      chain.stages.map(async (s) => ({
        stage: s.stage,
        edited: s.edited,
        lanes: await Promise.all(
          s.lanes.map(async (l) => ({
            speaker: l.speaker,
            path: l.path,
            missing: l.missing,
            duration: l.missing ? 0 : await durationOf(l.path).catch(() => 0),
            peaksReady: !l.missing && cachedPcmIfReady(l.path) !== null,
            // Surfaced so the UI can say a lane is being held down, and by how
            // much — an unannounced gain change in a comparison view is a lie.
            trimDb: l.missing ? 0 : Math.round(20 * Math.log10(await laneTrim(l.path)) * 10) / 10,
          })),
        ),
      })),
    );
    send("application/json", JSON.stringify({
      episode: chain.episode,
      dataToml: chain.dataToml,
      projectId: chain.projectId,
      composition: chain.composition,
      stages,
    }));
    return true;
  }

  // ── per-track words, drawn INTO each lane ─────────────────────────────────
  // From the producer's labeling file (`labelsDirFor`) rather than the combined
  // alignment: these are per-track anchors on the source clock, so a lane shows
  // the words of its own mic — which is the whole point when the question is
  // whether a word survived on the track that owns it.
  if (sub === "/labels") {
    const speaker = asTrackName(url.searchParams.get("speaker") ?? "");
    const s0 = parseFloat(url.searchParams.get("s0") ?? "0");
    const s1 = parseFloat(url.searchParams.get("s1") ?? "0");
    let labels: readonly TileLabel[] | null | undefined = null, note: string | undefined;
    try {
      // which file is this speaker's is a question about the project's tracks (lib/labels.ts
      // trackLabelFile), so it needs the open document; without it there is no word strip
      const doc = chain.projectId && getDoc ? getDoc(chain.projectId) : null;
      const read = chain.projectId && doc ? readTrackLabelsByName(projectOf(doc), speaker, labelsDirFor(chain.projectId)) : null;
      labels = read?.tilings?.edited.words;
      note = asCurrent(read).why;
    } catch {
      labels = null;
    }
    if (!labels) {
      send("application/json", JSON.stringify({ words: [], note: `no labels for ${speaker}` }));
      return true;
    }
    send("application/json", JSON.stringify({
      ...(note ? { note } : {}),
      words: labels
        .filter((l) => l.end > s0 && l.start < s1)
        .map((l) => ({ w: l.w, start: l.start, end: l.end })),
    }));
    return true;
  }

  // ── words on the source clock, from the combined alignment ────────────────
  if (sub === "/words") {
    const doc = chain.projectId && getDoc ? getDoc(chain.projectId) : null;
    if (!doc) {
      send("application/json", JSON.stringify({
        words: [],
        note: "no transcript — the server has a different project open",
      }));
      return true;
    }
    const s0 = parseFloat(url.searchParams.get("s0") ?? "0");
    const s1 = parseFloat(url.searchParams.get("s1") ?? "0");
    const all = wordsFromDoc(doc);
    send("application/json", JSON.stringify({
      words: s1 > s0 ? all.filter((w) => w.end > s0 && w.start < s1) : all,
      total: all.length,
    }));
    return true;
  }

  const stage = url.searchParams.get("stage");
  const speaker = url.searchParams.get("speaker");
  const lane = laneFor(chain, stage, speaker);
  if (!lane) return fail(send, "no-lane", `No lane ${stage}/${speaker} in episode ${episode}`), true;
  if (lane.missing) return fail(send, "missing-file", lane.path), true;

  const s0 = Math.max(0, parseFloat(url.searchParams.get("s0") ?? "0"));
  const s1 = Math.max(s0, parseFloat(url.searchParams.get("s1") ?? "0"));

  // ── peaks — from the shared PCM cache, decoding lazily ─────────────────────
  if (sub === "/peaks") {
    const ready = cachedPcmIfReady(lane.path);
    if (!ready) {
      void startDecode(lane.path).catch(() => {});
      send("application/json", JSON.stringify({ decoding: true }));
      return true;
    }
    const n = Math.min(4000, Math.max(1, parseInt(url.searchParams.get("n") ?? "800", 10)));
    // Same peak/rms discriminator the editor's /peaks uses, so the two views
    // agree on what a bin means. dB is NOT a mode here — it's a display
    // transform the client applies to peak bins, which keeps it off the tile key.
    const mode: PeakMode = url.searchParams.get("mode") === "rms" ? "rms" : "peak";
    send("application/json", JSON.stringify({
      peaks: peaksFromPcm([ready], s0, s1, n, PEAKS_CACHE_SR, mode),
    }));
    return true;
  }

  // ── spectro — the same window, reduced to dB cells instead of peak bins ────
  // Stage comparison is where a spectrogram earns its keep: what a gate did to
  // the noise floor, what an enhancer invented in the top octave, where a seam
  // stops broadband energy mid-syllable. None of that is legible as an envelope.
  //
  // Costs NO extra disk. It reads the SAME 16 kHz PCM cache the waveform already
  // decoded for this lane (~5 GB for a full nine-lane episode, which is why the
  // decode is queued two at a time) — a spectrogram adds compute per request, not
  // bytes at rest. Ceiling is 8 kHz, the cache's Nyquist.
  if (sub === "/spectro") {
    const ready = cachedPcmIfReady(lane.path);
    if (!ready) {
      void startDecode(lane.path).catch(() => {});
      // EMPTY body, the octet-stream equivalent of /peaks' {decoding:true}: the
      // client keeps the waveform up and retries rather than caching the answer.
      // Caching an empty tile would pin a black lane there forever.
      send("application/octet-stream", Buffer.alloc(0));
      return true;
    }
    const n = Math.min(SPECTRO_MAX_TIME_BINS, Math.max(1, parseInt(url.searchParams.get("n") ?? "512", 10)));
    const bands = Math.min(SPECTRO_MAX_BANDS, Math.max(1, parseInt(url.searchParams.get("bands") ?? "128", 10)));
    const cells = spectroFromArray(readMixWindow([ready], s0, s1, PEAKS_CACHE_SR), PEAKS_CACHE_SR, n, bands);
    send("application/octet-stream", Buffer.from(cells.buffer, cells.byteOffset, cells.length));
    return true;
  }

  // ── audio — ffmpeg window at full rate, straight off the original file ─────
  if (sub === "/audio") {
    const dur = s1 - s0;
    if (dur <= 0 || dur > MAX_WINDOW_S) {
      return fail(send, "bad-window", `Window must be 0 < d <= ${MAX_WINDOW_S}s (got ${dur})`), true;
    }
    try {
      // -ss BEFORE -i is the fast input seek; -ac 1 because every lane is mono
      // and the page plays one lane at a time.
      //
      // pcm_f32le is NOT incidental. normalize-pair writes float WAVs that run
      // OVER full scale — measured on a real episode: host +3.2 dB, guest +15.6 dB peak —
      // which is legal in float and is corrected downstream by the gate (the
      // shipped _cleaned.wav has 3 samples at peak, i.e. it does not clip). But
      // ffmpeg's default wav encoder is pcm_s16le, so serving those lanes as
      // s16 hard-clipped every sample above 0 dBFS: on guest/normalize that is
      // everything within 15.6 dB of the peak, which is most of the speech. It
      // rendered as gross distortion and read as "the playback is just fuzz".
      //
      // Float carries the over-unity samples intact; the client measures the
      // true peak of the decoded buffer and applies the minimum headroom trim
      // needed to keep Web Audio's ±1.0 output from clipping in turn.
      const trim = await laneTrim(lane.path);
      const { stdout } = await execFileAsync(
        "ffmpeg",
        ["-v", "error", "-ss", String(s0), "-t", String(dur), "-i", lane.path,
         "-ac", "1", "-ar", String(AUDITION_SR),
         // Constant for the whole episode (see lanePeak), so successive windows
         // join at the same level and continuous play doesn't pump.
         ...(trim < 1 ? ["-af", `volume=${trim.toFixed(6)}`] : []),
         "-c:a", "pcm_f32le", "-f", "wav", "-"],
        { maxBuffer: 1 << 28, encoding: "buffer" },
      );
      send("audio/wav", stdout as unknown as Buffer);
    } catch (e) {
      fail(send, "transcode-failed", e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  fail(send, "unknown-route", url.pathname);
  return true;
}
