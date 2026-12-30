#!/usr/bin/env tsx
/**
 * export-wav.ts — the composition's master WAV, mixed with the Descript app's export rules,
 * without the app, from the ORIGINAL uploaded media.
 *
 *   descript export-wav <project> --comp <name> --out <file.wav|file.mp3> [--range 0:30-1:00] [--source original|app-proxy] [--force]
 *
 * The mix is the app's (Export → Audio → WAV, 48 kHz, normalize off): the timeline build (a 10 ms
 * linear crossfade centred on every clip-to-clip edit, 5 ms fade-in/out next to gaps), the
 * engine's sample placement and AudioParam ramps, multiplicative gain, float32 summing, length
 * ceil(duration · 48000), and ffmpeg's f32→s16 round with no dither. Spec: docs/wav-export.md.
 *
 * The media is NOT the app's. The app mixes 256 kbps AAC proxies (MTS); this mixes each asset's
 * original upload (downloaded once, cached as <guid>.original.audio in the audio cache), one source
 * per clip. A 48 kHz mono PCM WAV is read in place; anything else is converted once to 48 kHz mono
 * f32 with a pinned ffmpeg swr resampler (lib/audio/mixdown-media.ts `originalConversionArgs`)
 * and the run says so.
 *
 * --source app-proxy: the regression check. Mixes the app's AAC proxy fragments with the app's
 * per-fragment scheduling (and its one-frame slip), so the output null-tests against an app export
 * (measured residual RMS −128.6 dBFS) and proves the fade/gain/rounding logic is the app's.
 *
 * Read-only on the project: one document read, then per asset either one artifacts GET + the
 * original's download, or (app-proxy) one playlist POST that mints signed URLs + fragment GETs.
 *
 * A pause put into the composition (a gap: a clip with no recording) is digital silence in the app's mix.
 * Where the tape around it has a room you can hear, that is a hole, so here the gap gets a quiet moment
 * of that tape (lib/audio/room-fill.ts). --silent-gaps leaves them as the app does; so does app-proxy.
 *
 * Music pinned under the composition is in it (lib/music-mix.ts): its trims, gain, fades and volume line. It is summed
 * after the room is put under the pauses, so that a pause music plays over has both. app-proxy still refuses layers.
 *
 * Refuses (rather than approximates) anything the port has not been checked against: speed
 * changes, clip/track/comp effects (Studio Sound, EQ...), pinned layers with sound that are not music, ducking, room tone,
 * a struck clip on a track, comp gain ≠ 1. The message names what it found. A struck clip of the
 * composition takes no time, as in the app.
 *
 * Flags: --comp <name> (exact or unique substring; default the only comp) · --out <file>
 *        (default "<comp>.wav"; never overwritten; .mp3 makes a 160 kbps mp3, to send) · --range <a>-<b> renders a
 *        piece, which then starts at a: each a comp time (s, m:ss, h:mm:ss) or a word, `word:so#2-end:done#1`. A word
 *        end reaches into the pause beside it, 0.35 s at most, as word times are not exact · --source original (default) | app-proxy ·
 *        --silent-gaps · --force (read a doc failing validation)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { commandFlags, flagAs, FlagError, orFlagExit } from "./flags.js";
import { outputPath } from "./typed-path.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { pickExportComp, safeFileStem } from "./export.js";
import { parseDurationMs } from "../lib/seams.js";
import { buildMixTimeline, type MixTimeline } from "../lib/mixdown.js";
import { renderMix, totalFrames, wavHeader, SAMPLE_RATE, placeClip, type MediaSource } from "../lib/audio/mixdown-render.js";
import { FragmentMedia, type SegmentFiles } from "../lib/audio/mixdown-media.js";
import { fetchAudioPlaylist, MtsSegments } from "../lib/descript-api.js";
import { deadStretches, fillGap, ROOM_REACH_S, type Span } from "../lib/audio/room-fill.js";
import { compPlaces } from "../lib/coordinate-clock.js";
import { formatTimeHundredths } from "../lib/utils.js";
import { mustGet } from "../lib/maps.js";
import { compWords } from "../lib/music-beds.js";
import { buildMusicTimeline } from "../lib/music-mix.js";
import { endOf, placeNamed } from "../lib/fst/music-ops.js";
import type { ResolvedComposition, ResolvedProject } from "../lib/types.js";
import { assetsOf, Originals } from "./original-media.js";
import { runMain } from "./exit.js";

const USAGE = "Usage: descript export-wav <project> [--comp <name>] [--out <file.wav|file.mp3>] [--range <a>-<b>] [--source original|app-proxy] [--silent-gaps] [--force]";
const SOURCES = ["original", "app-proxy"] as const;
type Source = (typeof SOURCES)[number];

export function parseRange(s: string): [number, number] {
  const m = /^\s*([^-\s]+)\s*-\s*([^-\s]+)\s*$/.exec(s);
  if (!m) throw new Error(`wants <a>-<b> (seconds, m:ss or h:mm:ss), got "${s}"`);
  const a = parseDurationMs(m[1]) / 1000;
  const b = parseDurationMs(m[2]) / 1000;
  if (!(b > a)) throw new Error(`the end must be after start (${s})`);
  return [a, b];
}

/** s — how far a range that ends on a word goes on into the quiet beside it */
const WORD_PAD_S = 0.35;
type Place = string | number;
const isWord = (s: string): boolean => /^(word|end):/.test(s);

/** `--range` as typed: two times, or a word at either end. A word can have a "-" in it. */
export function readRange(s: string): [Place, Place] {
  if (!/(?:word|end):/.test(s)) return parseRange(s);
  const side = (x: string): Place | null => { if (isWord(x)) return x; try { return parseDurationMs(x) / 1000; } catch { return null; } };
  for (let i = s.indexOf("-"); i >= 0; i = s.indexOf("-", i + 1)) {
    const a = side(s.slice(0, i).trim()), b = side(s.slice(i + 1).trim());
    if (a !== null && b !== null) return [a, b];
  }
  throw new Error(`wants <a>-<b>, each a time, word:<w>#<n> or end:<w>#<n>, got "${s}"`);
}

/** The composition times a typed range means. */
export function placeRange(project: ResolvedProject, rc: ResolvedComposition, [a, b]: [Place, Place]): [number, number] {
  const words = compWords(project, rc);
  const pad = (place: Place, side: -1 | 1): number => {
    if (typeof place === "number") return place;
    const t = placeNamed(project, rc, place), beside = side < 0 ? words.filter((w) => w.time < t - 1e-3).map((w) => endOf(rc, w)) : words.filter((w) => w.time >= t - 1e-3).map((w) => w.time);
    const next = side < 0 ? Math.max(0, ...beside.map((x) => Math.min(x, t))) : Math.min(rc.duration, ...beside);
    return t + side * Math.min(WORD_PAD_S, Math.abs(next - t) / 2);
  };
  const from = pad(a, -1), to = pad(b, 1);
  if (!(to > from)) throw new Error(`--range: "${b}" is not after "${a}" in the composition`);
  return [from, to];
}

/** The frames `--range` (comp seconds) asks for, of `total`; all of them without one. An end past the
 *  composition's is the composition's end; a start there has nothing to render, and is refused. */
export function rangeFrames(range: [number, number] | undefined, total: number): [number, number] {
  if (!range) return [0, total];
  const [f0, f1] = range.map((s) => Math.round(s * SAMPLE_RATE));
  if (f0 >= total) throw new FlagError(`--range: starts at ${range[0]} s, and the composition is ${(total / SAMPLE_RATE).toFixed(3)} s long`);
  return [f0, Math.min(total, f1)];
}

/** Which fragments of which asset a frame range needs (prefetch list). */
export function neededFragments(tl: MixTimeline, providers: Map<string, SegmentFiles>, f0: number, f1: number): Map<string, Set<number>> {
  const need = new Map<string, Set<number>>();
  for (const tr of tl.tracks) {
    for (const c of tr.clips) {
      const p = placeClip(c);
      const a = Math.max(p.S, f0);
      const b = Math.min(p.S + p.L, f1);
      if (b <= a) continue;
      const prov = mustGet(providers, c.assetGuid, "audio playlist");
      const m0 = p.M + (a - p.S);
      const m1 = p.M + (b - p.S);
      const set = need.get(c.assetGuid) ?? new Set<number>();
      for (let i = 0; i < prov.count; i++) {
        const S = prov.startFrame(i);
        const E = i + 1 < prov.count ? prov.startFrame(i + 1) : Infinity;
        if (S < m1 && E > m0) set.add(i);
      }
      need.set(c.assetGuid, set);
    }
  }
  return need;
}

/** Fill `into` from the file: one read gives at most 2 GB, and may give less than was asked. */
function readAll(fd: number, into: Buffer, at: number): void {
  for (let got = 0; got < into.length; ) {
    const n = fs.readSync(fd, into, got, Math.min(into.length - got, 1 << 28), at + got);
    if (n === 0) throw new Error("the rendered file ended early");
    got += n;
  }
}

/** Put the room under the gaps of a rendered file, and say what became of them. */
function fillGaps(file: string, headerBytes: number, all: Span[]): void {
  const fd = fs.openSync(file, "r+");
  try {
    const frames = (fs.fstatSync(fd).size - headerBytes) / 2;
    const put = all.map(([a, b]): Span => [Math.max(0, a), Math.min(frames, b)]).filter(([a, b]) => b > a);
    // and where every track is muted at once
    const whole = new Int16Array(frames);
    readAll(fd, Buffer.from(whole.buffer), headerBytes);
    const muted = deadStretches(whole, SAMPLE_RATE).filter(([a, b]) => a > 0 && b < frames && !put.some(([x, y]) => a < y && b > x));
    const gaps = [...put, ...muted];
    const left: string[] = [];
    const reach = ROOM_REACH_S * SAMPLE_RATE;
    for (const [a, b] of gaps) {
      const w0 = Math.max(0, a - reach), w1 = Math.min(frames, b + reach);
      const pcm = new Int16Array(w1 - w0);
      const bytes = Buffer.from(pcm.buffer);
      fs.readSync(fd, bytes, 0, bytes.length, headerBytes + w0 * 2);
      const near = gaps.filter(([x, y]) => y > w0 && x < w1).map(([x, y]): Span => [x - w0, y - w0]);
      const got = fillGap(pcm, [a - w0, b - w0], near, SAMPLE_RATE);
      if (got.filled) fs.writeSync(fd, bytes, 0, bytes.length, headerBytes + w0 * 2);
      else left.push(`${formatTimeHundredths(a / SAMPLE_RATE)} (${got.why})`);
    }
    if (gaps.length > 0) console.log(`5. Dead stretches: ${put.length} pause(s) put in, ${muted.length} where every track is muted; ${gaps.length - left.length} of ${gaps.length} filled with the room beside them${left.length > 0 ? `; left silent: ${left.join(", ")}` : ""}`);
  } finally {
    fs.closeSync(fd);
  }
}

/** The music under what is rendered, added to it in place. Returns how many samples were too loud to hold. */
async function addMusic(file: string, headerBytes: number, music: MixTimeline, media: MediaSource, f0: number, f1: number): Promise<number> {
  const fd = fs.openSync(file, "r+");
  let clipped = 0;
  try {
    await renderMix(music, media, {
      f0, f1,
      onWindow: (pcm, a) => {
        const had = new Int16Array(pcm.length), bytes = Buffer.from(had.buffer), at = headerBytes + (a - f0) * 2;
        readAll(fd, bytes, at);
        for (let i = 0; i < pcm.length; i++) {
          const v = had[i] + pcm[i];
          if (v > 32767 || v < -32768) clipped++;
          had[i] = Math.max(-32768, Math.min(32767, v));
        }
        fs.writeSync(fd, bytes, 0, bytes.length, at);
      },
    });
  } finally {
    fs.closeSync(fd);
  }
  return clipped;
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags("export-wav", { values: ["comp", "range", "source"], writes: ["out"], booleans: ["force", "silent-gaps"] });
  if (positional.length === 0) throw new Error(USAGE);

  const source = (options.source ?? "original") as Source;
  if (!SOURCES.includes(source)) throw new Error(`--source wants ${SOURCES.join(" | ")}, got "${options.source}"`);

  const range = orFlagExit(() => flagAs(options, "range", readRange));
  const { jwt, projectId } = await resolveProjectId(positional[0]);
  const backup = await createBackup(jwt, projectId, { force: options.force === "true" });
  const resolved = resolveProject(backup.doc);
  const comp = pickExportComp(resolved.compositions, options.comp, backup.project.name);
  const original = source === "original";
  const tl = buildMixTimeline(resolved.doc, comp.composition, { speechOnly: original }), music = original ? buildMusicTimeline(resolved.doc, comp) : null;
  const total = totalFrames(tl);
  const [f0, f1] = orFlagExit(() => rangeFrames(range && placeRange(resolved, comp, range), total));
  const out = options.out ?? outputPath(`${safeFileStem(tl.compName)}.wav`);
  if (fs.existsSync(out)) throw new Error(`${out} already exists — pass --out <new file> (never overwritten).`);
  const mp3 = /\.mp3$/i.test(out);
  const nclips = tl.tracks.reduce((n, t) => n + t.clips.length, 0);
  console.log(`2. "${tl.compName}": ${tl.tracks.length} tracks, ${nclips} clips, ${music?.tracks.length ? `${music.tracks.length} music layers, ` : ""}${total} frames (${(total / SAMPLE_RATE).toFixed(3)} s)`);

  const assets = assetsOf(tl, ...(music ? [music] : []));
  let media: MediaSource & { close?: () => void };
  if (source === "original") {
    console.log(`3. Original uploads (${assets.length} assets)...`);
    media = await new Originals(jwt, projectId, (l) => console.log(l)).open(assets);
  } else {
    console.log("3. App audio proxies (MTS, AAC)...");
    const providers = new Map<string, MtsSegments>();
    for (const a of assets) providers.set(a, new MtsSegments(a, await fetchAudioPlaylist(jwt, projectId, a)));
    const need = neededFragments(tl, providers, f0, f1);
    const jobs = [...need].flatMap(([a, s]) => [...s].map((i) => [a, i] as const));
    let done = 0;
    const queue = [...jobs];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let j = queue.shift(); j; j = queue.shift()) {
          await mustGet(providers, j[0], "audio playlist").file(j[1]);
          if (++done % 50 === 0 || done === jobs.length) console.log(`   ${done}/${jobs.length} fragments`);
        }
      }),
    );
    media = new FragmentMedia(providers as Map<string, SegmentFiles>);
  }

  console.log(`4. Rendering ${((f1 - f0) / SAMPLE_RATE).toFixed(1)} s...`);
  const tmp = `${out}.partial`;
  const fd = fs.openSync(tmp, "w");
  const header = source === "app-proxy" ? wavHeader((f1 - f0) * 2, tl.compName) : wavHeader((f1 - f0) * 2, tl.compName, SAMPLE_RATE, "studio descript export-wav", "original media");
  fs.writeSync(fd, header);
  let last = Date.now();
  await renderMix(tl, media, {
    f0,
    f1,
    schedule: source === "app-proxy" ? "app-chunks" : "clip",
    onWindow: (pcm, _a, b) => {
      fs.writeSync(fd, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      if (Date.now() - last > 10_000) {
        console.log(`   ${((b - f0) / (f1 - f0) * 100).toFixed(0)}%`);
        last = Date.now();
      }
    },
  });
  fs.closeSync(fd);
  if (source === "original" && options["silent-gaps"] !== "true") {
    const gaps = compPlaces(resolved.compositions.find((c) => c.composition === comp.composition)?.taus ?? []).filter((p) => !p.tau.audioSegment?.mediaRefId && p.end > p.start); // the app's own gap clips too, which isSpacer does not count
    fillGaps(tmp, header.length, gaps.map((p): Span => [Math.round(p.start * SAMPLE_RATE) - f0, Math.round(p.end * SAMPLE_RATE) - f0]));
  }
  if (music?.tracks.length) {
    const clipped = await addMusic(tmp, header.length, music, media, f0, f1);
    console.log(`6. Music: ${music.tracks.length} layers laid under it${clipped ? `; ${clipped} samples were too loud and are clipped: turn the music down (descript music level)` : ""}`);
  }
  media.close?.();
  if (mp3) {
    // a file of its own until it is whole, as the WAV has
    const made = `${out}.partial.mp3`;
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", tmp, "-map_metadata", "-1", "-b:a", "160k", made]);
    fs.rmSync(tmp);
    fs.renameSync(made, out);
  } else fs.renameSync(tmp, out);
  console.log(`   → ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
