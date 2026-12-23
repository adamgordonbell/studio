/**
 * conversation.ts — small made-up recordings for the text and roll-up laws
 * (clip-text-laws.test.ts, rollup-laws.test.ts): people who overlap, pause and answer in each
 * other's pauses, and the clips an edited track has. Same seed, same conversation.
 */
import { asTrack, type TrackT } from "../lib/clock-types.js";
import { makeTau, type MakeTauOpts } from "../lib/store/make.js";
import { rollUpTracks, type RollupTrack } from "../lib/resolve-formatted-words.js";
import { asRawWords } from "../lib/text-layer.js";
import type { AlignmentWord, AudioEnergies, TrackTau } from "../lib/types.js";

/** Repeatable numbers in [0, 1) (mulberry32): a failure names its seed. */
export function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export type Next = ReturnType<typeof numbers>;
export const oneOf = <T>(next: Next, of: readonly T[]): T => of[Math.floor(next() * of.length)];

/** A word as its speaker's track has it. */
export interface Said { word: string; text: string; start: number; end: number }

/** One speaker's recording: words, loudness at 10 Hz, and the clips that play it. */
export interface Speaker { name: string; said: Said[]; level: number[]; taus: TrackTau[] }

const cent = (x: number) => Math.round(x * 100) / 100;

/** `length` seconds of one speaker: runs of words with pauses, some of them commas, full stops and paragraphs. */
export function speaker(next: Next, name: string, length: number): Speaker {
  const said: Said[] = [];
  for (let t = cent(next() * 2); t < length - 1; ) {
    const end = cent(t + 0.1 + next() * 0.5), word = `${name}${said.length}`;
    said.push({ word, text: next() < 0.2 ? `${word.toUpperCase()},` : word, start: t, end });
    const last = said[said.length - 1];
    last.text += next() < 0.15 ? ".\n" : " ";
    t = cent(end + (next() < 0.6 ? next() * 0.15 : next() * 2));
  }
  const level = Array.from({ length: length * 10 }, () => Math.floor(next() * 8000));
  const whole: Speaker = { name, said, level, taus: [] };
  return { ...whole, taus: [clipOf(whole, 0, length)] };
}

/** A clip of the recording. Its words are those that start in it: the edits below cut at words. */
export const clipOf = (s: Speaker, from: number, to: number, more: Partial<MakeTauOpts<TrackT>> = {}): TrackTau =>
  makeTau({ text: s.said.filter((w) => w.start >= from - 1e-9 && w.start < to - 1e-9).map((w) => w.text).join("") || " ", mediaRefId: s.name, offset: asTrack(from), duration: to - from, ...more });
export const silence = (duration: number): TrackTau => makeTau({ text: " ", offset: asTrack(0), duration, gain: 0 });

/** The track with `put` in place of the stretch of the recording from `from` to `to`, where one clip plays it all. */
export function replaceSpan(s: Speaker, from: number, to: number, put: TrackTau[]): Speaker {
  const taus = s.taus.flatMap((tau) => {
    const a = tau.audioSegment, end = a ? a.offset + a.duration : 0;
    if (!a?.mediaRefId || a.offset > from || end < to) return [tau];
    const { gain } = a;
    return [...(from > a.offset ? [clipOf(s, a.offset, from, { gain })] : []), ...put, ...(end > to ? [clipOf(s, to, end, { gain })] : [])];
  });
  return { ...s, taus };
}

const energiesOf = (level: number[]): AudioEnergies => {
  const values = Uint16Array.from(level);
  return { hz: 10, rmsValuesEncoded: [{ offset: 0, length: values.length, rmsValuesEncoded: Buffer.from(values.buffer).toString("base64") }] };
};
const alignmentOf = (s: Speaker): AlignmentWord<TrackT>[] => s.said.map((w) => ({ word: w.word, startTime: asTrack(w.start), endTime: asTrack(w.end), speaker: { speakerId: s.name } }));

/** The speakers as a sequence's tracks, the way the roll-up reads them. */
export const tracksOf = (speakers: Speaker[]): RollupTrack[] => speakers.map((s) => ({ taus: s.taus, alignment: asRawWords(alignmentOf(s)), energies: energiesOf(s.level) }));
export const rolled = (speakers: Speaker[]) => rollUpTracks(tracksOf(speakers));
