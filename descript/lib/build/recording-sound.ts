/**
 * recording-sound.ts — the tracks of one recording as the voices in it.
 *
 * In: each track's speaker, level and tiles, on the recording's clock. Out: its `RecordingSound`. A
 * voice with two tracks (a spare microphone, a recording stopped and started again) is one voice that
 * talks when either track does.
 */

import type { LabelAnchor, RecordingSound, TrackE, VoiceSound } from "./edge-inputs.js";

export interface TrackSound extends VoiceSound {
  speakerId: string;
}

export function recordingSound(tracks: readonly TrackSound[], mix?: TrackE): RecordingSound {
  const voices = new Map<string, VoiceSound>();
  for (const { speakerId, level, words, noise } of tracks) {
    const was = voices.get(speakerId);
    voices.set(speakerId, was ? oneVoice(was, { level, words, noise }) : { level, words, noise });
  }
  return { mix, voices };
}

const bySpan = (a: { s: number }, b: { s: number }) => a.s - b.s;

function oneVoice(a: VoiceSound, b: VoiceSound): VoiceSound {
  return {
    level: a.level && b.level ? louder(a.level, b.level) : (a.level ?? b.level),
    words: a.words && b.words ? [...tailsBefore(a.words, b.words), ...tailsBefore(b.words, a.words)].sort(bySpan) : (a.words ?? b.words),
    noise: a.noise && b.noise ? [...a.noise, ...b.noise].sort(bySpan) : (a.noise ?? b.noise),
  };
}

/** The louder of two tracks at each moment; quiet under the higher of their floors, since the noisier
 *  track is never under the other's. */
function louder(a: TrackE, b: TrackE): TrackE {
  const [long, short] = a.rms.length >= b.rms.length ? [a, b] : [b, a];
  const rms = long.rms.slice();
  short.rms.forEach((v, i) => {
    if (v > rms[i]) rms[i] = v;
  });
  return { rms, hz: long.hz, threshold: Math.max(a.threshold, b.threshold) };
}

/** `words`, each one's silence ending where the other track has the voice's next word. */
function tailsBefore(words: readonly LabelAnchor[], other: readonly LabelAnchor[]): LabelAnchor[] {
  let i = 0;
  return words.map((w) => {
    while (i < other.length && other[i].s <= w.e) i++;
    const next = other[i];
    return w.tail != null && next && next.s < w.tail ? { ...w, tail: next.s } : w;
  });
}
