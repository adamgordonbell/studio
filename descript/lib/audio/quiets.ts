/**
 * quiets.ts — where the voice is and is not, in a stretch of finished sound.
 *
 *   in      samples of the speech alone, and how loud the voice in them is
 *   out     the quiets between the sounds, the level at an instant, how loud the talk is
 *   owns    when a frame is speech: a word's start is steep and its tail long, so each has its own level
 *   not     which word is which, or what is done in a quiet (lib/bar-score-plan.ts)
 *
 * Word times come from a speech recogniser and are up to 0.35 s off the sound. A line that has to start on a
 * beat, and a cut that must miss a word, go by this instead. Seconds here are from the start of the samples.
 */

const FRAME_S = 0.01;
/** dB under the loud parts of the voice: over it somebody is starting to speak; a breath is under it */
const ONSET_DB = 27;
/** dB under them where the tail of a word is over, unless the room is louder than that */
const TAIL_DB = 40;
/** dB — how far over the room a tail still is one */
const OVER_ROOM_DB = 8;
/** s — a sound shorter than this, with quiet on both sides, is a click */
const CLICK_S = 0.05;
/** s — a quiet shorter than this is inside a word */
export const QUIET_MIN_S = 0.12;
/** s — the longest a tail goes on after the word is under the onset level */
const TAIL_MAX_S = 0.4;

const power = (pcm: Float32Array, a: number, b: number): number => {
  let s = 0;
  const from = Math.max(0, a), to = Math.min(pcm.length, b);
  for (let i = from; i < to; i++) s += pcm[i] * pcm[i];
  return to > from ? s / (to - from) : 0;
};
const dbOf = (p: number): number => 10 * Math.log10(p + 1e-12);

/** The level of `seconds` of sound from `at`, in dB. */
export const levelFrom = (pcm: Float32Array, sr: number, at: number, seconds: number): number => dbOf(power(pcm, Math.round(at * sr), Math.round((at + seconds) * sr)));

export interface Hearing {
  /** dB of the loud parts of the voice */
  voice: number;
  /** dB: over it somebody starts to speak, under it a word is over */
  onset: number;
  tail: number;
}

const framesOf = (pcm: Float32Array, sr: number): number[] => {
  const hop = Math.round(FRAME_S * sr);
  return Array.from({ length: Math.floor(pcm.length / hop) }, (_, f) => dbOf(power(pcm, f * hop - hop / 2, (f + 1) * hop + hop / 2)));
};

/** What counts as speech here. Null where there is none. */
export function hearingOf(pcm: Float32Array, sr: number): Hearing | null {
  // digital silence is no room: a pause put in would pull the room down
  const db = framesOf(pcm, sr).filter((d) => d > -110).sort((a, b) => a - b);
  if (db.length < 1 / FRAME_S) return null;
  const at = (p: number): number => db[Math.min(db.length - 1, Math.floor(p * db.length))];
  const voice = at(0.9), onset = voice - ONSET_DB;
  return { voice, onset, tail: Math.min(onset - 3, Math.max(voice - TAIL_DB, at(0.05) + OVER_ROOM_DB)) };
}

export interface Quiet {
  /** the last sound is over */
  from: number;
  /** the next one starts */
  to: number;
}

/** The quiets of `QUIET_MIN_S` and more, the one before the first sound and the one after the last among them. */
export function quietsIn(pcm: Float32Array, sr: number, { onset, tail }: Hearing): Quiet[] {
  const db = framesOf(pcm, sr), loud = db.map((d) => d > onset);
  for (let f = 0; f < loud.length;) {
    let e = f;
    while (e < loud.length && loud[e] === loud[f]) e++;
    if (loud[f] && f > 0 && e < loud.length && (e - f) * FRAME_S < CLICK_S) loud.fill(false, f, e);
    f = e;
  }
  const out: Quiet[] = [];
  for (let f = 0; f < loud.length;) {
    let e = f;
    while (e < loud.length && loud[e] === loud[f]) e++;
    if (!loud[f] && (e - f) * FRAME_S >= QUIET_MIN_S - 1e-9) {
      let q = f;
      while (f > 0 && q < e - 5 && db[q] > tail && (q - f) * FRAME_S < TAIL_MAX_S) q++;
      out.push({ from: q * FRAME_S, to: e === loud.length ? pcm.length / sr : e * FRAME_S });
    }
    f = e;
  }
  return out;
}

/** The quietest instant between two, and of equals the one nearest the middle. */
export function quietestIn(pcm: Float32Array, sr: number, from: number, to: number): number {
  const mid = (from + to) / 2, look = 0.04;
  let best = { at: mid, score: Infinity };
  for (let at = from; at <= to + 1e-9; at += FRAME_S) {
    const score = Math.max(-90, levelFrom(pcm, sr, at - look / 2, look)) + (3 * Math.abs(at - mid)) / Math.max(0.1, to - from);
    if (score < best.score) best = { at, score };
  }
  return best.at;
}

/** How loud the talk is while there is any, in dB. Null where there is none. */
export function voiceLevel(pcm: Float32Array, sr: number, { onset }: Hearing): number | null {
  const hop = Math.round(FRAME_S * sr);
  let sum = 0, n = 0;
  for (let i = 0; i + hop <= pcm.length; i += hop) {
    if (dbOf(power(pcm, i, i + 10 * hop)) <= onset) continue;
    sum += power(pcm, i, i + hop);
    n++;
  }
  return n ? dbOf(sum / n) : null;
}
