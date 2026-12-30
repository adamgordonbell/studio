/**
 * note-frames.ts — a recording of music as the notes that sound in it, 100 times a second: what says whether two bars
 * of it are the same.
 *
 *   in      a recording
 *   out     per hundredth of a second, how strong each of 48 semitones is (E1 to E♭5); how alike two stretches are
 *   owns    the measure, and keeping it by file, on disk and in memory: an editor asks again after every edit
 *   not     which bars a composition plays, or how much repeating is too much (lib/fst/music-variety.ts)
 */
import fs from "node:fs";
import path from "node:path";
import { dropOldest } from "../maps.js";
import { AUDIO_CACHE_DIR, noteCacheUse } from "../audio-cache-dir.js";
import { fileIdentityKey } from "./audio-energy.js";
import { decodeFragment } from "./mixdown-media.js";
import { fft, hann } from "./spectro.js";

export const NOTE_SR = 11025;
const HOP = 110, FFT = 2048, LOWEST = 28;
export const NOTES = 48;
export const NOTE_FPS = NOTE_SR / HOP;

/** `strength[f * NOTES + n]`. `key`: the same for the same recording, told by its file. */
export interface NoteFrames { readonly strength: Float32Array; readonly frames: number; readonly key: string }

interface Band { from: number; weights: Float64Array }
/** Per semitone, the FFT bins that count for it and how much: a bell 0.4 of a semitone wide. */
const bands: Band[] = Array.from({ length: NOTES }, (_, n) => {
  const all = Array.from({ length: FFT / 2 + 1 }, (_, k) => Math.exp(-0.5 * ((69 + 12 * Math.log2(Math.max((k * NOTE_SR) / FFT, 1) / 440) - LOWEST - n) / 0.4) ** 2));
  const counts = all.flatMap((w, k) => (w > 1e-7 ? [k] : [])), from = counts[0] ?? 0;
  return { from, weights: Float64Array.from(counts, (k) => all[k]) };
});

const BATCH = 256;
/** `pcm`: mono, at NOTE_SR. Lets others run now and then: a minute of music is most of a second of work. */
export async function noteFrames(pcm: Float32Array, key: string): Promise<NoteFrames> {
  const frames = Math.floor((pcm.length + FFT / 2) / HOP) + 1, strength = new Float32Array(frames * NOTES);
  const re = new Float64Array(FFT), im = new Float64Array(FFT), window = hann(FFT), size = [new Float64Array(FFT / 2 + 1), new Float64Array(FFT / 2 + 1)];
  // two frames to an FFT: of a real signal in each part, both spectra can be read off the one
  for (let f = 0; f < frames; f += 2) {
    if (f % BATCH === 0) await new Promise(setImmediate);
    const from = f * HOP - FFT / 2;
    for (let i = 0; i < FFT; i++) { re[i] = (pcm[from + i] ?? 0) * window[i]; im[i] = (pcm[from + HOP + i] ?? 0) * window[i]; }
    fft(re, im);
    for (let k = 0; k <= FFT / 2; k++) {
      const m = (FFT - k) % FFT;
      size[0][k] = Math.hypot(re[k] + re[m], im[k] - im[m]) / 2;
      size[1][k] = Math.hypot(im[k] + im[m], re[m] - re[k]) / 2;
    }
    for (let j = 0; j < 2 && f + j < frames; j++) bands.forEach((b, n) => {
      let sum = 0;
      for (let i = 0; i < b.weights.length; i++) sum += b.weights[i] * size[j][b.from + i];
      strength[(f + j) * NOTES + n] = Math.log1p(3 * sum);
    });
  }
  return { strength, frames, key };
}

const read = new Map<string, Promise<NoteFrames>>();
const KEPT = 32;
/** The same of a file, worked out once. */
export async function notesOfFile(file: string): Promise<NoteFrames> {
  const key = fileIdentityKey(file), had = read.get(key);
  if (had) return had;
  const made = fromDisk(file, key);
  read.set(key, made);
  dropOldest(read, KEPT);
  made.catch(() => read.delete(key));
  return made;
}
async function fromDisk(file: string, key: string): Promise<NoteFrames> {
  const kept = path.join(AUDIO_CACHE_DIR, `file-${key}.notes`);
  if (fs.existsSync(kept)) {
    noteCacheUse(kept);
    const bytes = fs.readFileSync(kept), strength = new Float32Array(new Uint8Array(bytes).buffer);
    return { strength, frames: strength.length / NOTES, key };
  }
  const made = await noteFrames(await decodeFragment(file, NOTE_SR), key), tmp = `${kept}.tmp-${process.pid}`;
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
  fs.writeFileSync(tmp, Buffer.from(made.strength.buffer));
  fs.renameSync(tmp, kept);
  return made;
}

/** A stretch without its mean, so that two are alike by which notes sound when and not by how loud they are. */
export function centred(v: Float32Array): Float32Array {
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  return v.map((x) => x - mean);
}
/** 1: the same notes at the same times. Of two `centred` stretches of one length. */
export function likeness(a: Float32Array, b: Float32Array): number {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return ab / Math.sqrt(aa * bb + 1e-9);
}
