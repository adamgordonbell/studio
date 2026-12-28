#!/usr/bin/env tsx
/**
 * export-wav.ts — the composition's master WAV, mixed with the Descript app's export rules,
 * without the app, from the ORIGINAL uploaded media.
 *
 *   descript export-wav <project> --comp <name> --out <file.wav> [--range 0:30-1:00] [--source original|app-proxy] [--force]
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
 * Refuses (rather than approximates) anything the port has not been checked against: speed
 * changes, clip/track/comp effects (Studio Sound, EQ...), pins/layers, ducking, room tone,
 * a struck clip on a track, comp gain ≠ 1. The message names what it found. A struck clip of the
 * composition takes no time, as in the app.
 *
 * Flags: --comp <name> (exact or unique substring; default the only comp) · --out <file>
 *        (default "<comp>.wav"; never overwritten) · --range <a>-<b> comp time (s, m:ss, h:mm:ss) to render
 *        a piece — the WAV then starts at a · --source original (default) | app-proxy ·
 *        --silent-gaps · --force (read a doc failing validation)
 */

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
import { FragmentMedia, OriginalMedia, prepareOriginal, type SegmentFiles } from "../lib/audio/mixdown-media.js";
import { downloadMediaArtifact, ensureFreshJwt, fetchAudioPlaylist, MtsSegments } from "../lib/descript-api.js";
import { deadStretches, fillGap, ROOM_REACH_S, type Span } from "../lib/audio/room-fill.js";
import { compPlaces } from "../lib/coordinate-clock.js";
import { formatTimeHundredths } from "../lib/utils.js";
import { mustGet } from "../lib/maps.js";
import { runMain } from "./exit.js";

const USAGE = "Usage: descript export-wav <project> [--comp <name>] [--out <file.wav>] [--range <a>-<b>] [--source original|app-proxy] [--silent-gaps] [--force]";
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

async function main(): Promise<void> {
  const { positional, options } = commandFlags("export-wav", { values: ["comp", "range", "source"], writes: ["out"], booleans: ["force", "silent-gaps"] });
  if (positional.length === 0) throw new Error(USAGE);

  const source = (options.source ?? "original") as Source;
  if (!SOURCES.includes(source)) throw new Error(`--source wants ${SOURCES.join(" | ")}, got "${options.source}"`);

  const range = orFlagExit(() => flagAs(options, "range", parseRange));
  const { jwt: jwt0, projectId } = await resolveProjectId(positional[0]);
  let jwt = jwt0;
  const backup = await createBackup(jwt, projectId, { force: options.force === "true" });
  const resolved = resolveProject(backup.doc);
  const comp = pickExportComp(resolved.compositions, options.comp, backup.project.name);
  const tl = buildMixTimeline(resolved.doc, comp.composition);
  const total = totalFrames(tl);
  const [f0, f1] = orFlagExit(() => rangeFrames(range, total));
  const out = options.out ?? outputPath(`${safeFileStem(tl.compName)}.wav`);
  if (fs.existsSync(out)) throw new Error(`${out} already exists — pass --out <new file> (never overwritten).`);
  const nclips = tl.tracks.reduce((n, t) => n + t.clips.length, 0);
  console.log(`2. "${tl.compName}": ${tl.tracks.length} tracks, ${nclips} clips, ${total} frames (${(total / SAMPLE_RATE).toFixed(3)} s)`);

  const assets = [...new Set(tl.tracks.flatMap((t) => t.clips.map((c) => c.assetGuid)))];
  let media: MediaSource & { close?: () => void };
  if (source === "original") {
    console.log(`3. Original uploads (${assets.length} assets)...`);
    const paths = new Map<string, string>();
    for (const a of assets) {
      jwt = ensureFreshJwt(jwt);
      const file = await downloadMediaArtifact(jwt, projectId, a, { type: "audio", quality: "original" });
      const prep = await prepareOriginal(file, SAMPLE_RATE);
      console.log(`   ${a.slice(0, 8)}  ${prep.converted ? `converted: ${prep.converted.how}` : "48 kHz mono PCM WAV, read in place"}`);
      paths.set(a, prep.path);
    }
    media = new OriginalMedia(paths, SAMPLE_RATE);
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
  media.close?.();
  if (source === "original" && options["silent-gaps"] !== "true") {
    const gaps = compPlaces(resolved.compositions.find((c) => c.composition === comp.composition)?.taus ?? []).filter((p) => !p.tau.audioSegment?.mediaRefId && p.end > p.start); // the app's own gap clips too, which isSpacer does not count
    fillGaps(tmp, header.length, gaps.map((p): Span => [Math.round(p.start * SAMPLE_RATE) - f0, Math.round(p.end * SAMPLE_RATE) - f0]));
  }
  fs.renameSync(tmp, out);
  console.log(`   → ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
