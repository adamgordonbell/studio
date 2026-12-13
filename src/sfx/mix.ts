// The sound-effect bus: every placed cue mixed into one mono file the length of the video, each at its level under
// the voice. One file rather than an audio entry per hit, so the pitch variation, the levels and sample-exact
// placement are done once here and both renderers and the preview play it as any other sound.
import type { PlacedCue } from "./cues";
import { type LibrarySound, SR } from "./library";

/**
 * Where the default puts each sound: its 3 s short-term loudness this far under the voice's integrated loudness.
 * -12 is the surveyed creators' level (docs/sfx.md § Against the reference videos); SPEECH_CLEARANCE_DB still holds
 * a sound under the speech right beside it.
 */
export const DEFAULT_LEVEL_DB = -12;
/** The bus never peaks over this (dBFS); past it a soft limiter rounds the top off. */
const CEILING = 10 ** (-1 / 20);

/** One sound read at `rate` (cubic interpolation: varispeed, pitch and length together). */
function resampled(x: Float32Array, rate: number): Float32Array {
  if (Math.abs(rate - 1) < 1e-6) return x;
  const n = Math.floor((x.length - 1) / rate);
  const out = new Float32Array(n);
  const at = (i: number) => (i < 0 ? 0 : i >= x.length ? 0 : x[i]);
  for (let j = 0; j < n; j++) {
    const t = j * rate;
    const i = Math.floor(t);
    const f = t - i;
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    out[j] = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
  }
  return out;
}

/** The gain in dB a cue plays at: its sound's short-term loudness brought to voice + level + trim + variation. */
export function cueGainDb(c: PlacedCue, sound: LibrarySound, voiceLufs: number, levelDb: number): number {
  return voiceLufs + levelDb + c.trimDb + c.jitterDb + (c.clearDb ?? 0) - sound.shortTermLufs;
}

/** A sound's loudest 100 ms stays at least this far under the loudest 100 ms of speech within SPEECH_AROUND_MS. */
export const SPEECH_CLEARANCE_DB = 9;
export const SPEECH_AROUND_MS = 300;

/**
 * Turn each cue down, never up, so its loudest 100 ms sits SPEECH_CLEARANCE_DB under the loudest 100 ms of the voice
 * around it: the effect gives way, the voice is never ducked. `voicePeak(t)` is that speech peak in LUFS (as the
 * render plays the voice), or null where there is no voice to read.
 */
export function clearSpeech(
  placed: PlacedCue[],
  sounds: Map<string, LibrarySound>,
  opts: { voiceLufs: number; levelDb: number; voicePeak: (hitMs: number) => number | null },
): PlacedCue[] {
  return placed.map((c) => {
    const s = sounds.get(c.sound);
    const peak = opts.voicePeak(c.hitMs);
    if (!s || peak === null) return c;
    const hit = s.hitLufs + cueGainDb({ ...c, clearDb: 0 }, s, opts.voiceLufs, opts.levelDb);
    const over = hit - (peak - SPEECH_CLEARANCE_DB);
    return over > 0 ? { ...c, clearDb: -over } : c;
  });
}

export function mixBus(
  placed: PlacedCue[],
  sounds: Map<string, LibrarySound>,
  opts: { durationMs: number; voiceLufs: number; levelDb: number },
): { samples: Float32Array; limitedDb: number } {
  const out = new Float32Array(Math.ceil((opts.durationMs / 1000) * SR));
  for (const c of placed) {
    const s = sounds.get(c.sound);
    if (!s) continue;
    const x = resampled(s.samples, c.rate);
    const g = 10 ** (cueGainDb(c, s, opts.voiceLufs, opts.levelDb) / 20);
    const at = Math.round((c.startMs / 1000) * SR);
    for (let i = 0; i < x.length && at + i < out.length; i++) out[at + i] += g * x[i];
  }
  let limitedDb = 0;
  for (let i = 0; i < out.length; i++) {
    const v = Math.abs(out[i]);
    if (v > CEILING * 0.9) {
      // soft knee from 0.9 of the ceiling up, never past it
      const knee = CEILING * 0.9;
      const over = v - knee;
      const room = CEILING - knee;
      out[i] = Math.sign(out[i]) * (knee + room * Math.tanh(over / room));
      limitedDb = Math.max(limitedDb, 20 * Math.log10(v / Math.abs(out[i])));
    }
  }
  return { samples: out, limitedDb };
}
