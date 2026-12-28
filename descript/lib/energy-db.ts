/**
 * Per-track energy in a time window — the primitive shared by the build's
 * edge/notch search and the audio-gate lints (tau-cut-sound, tau-suspect-seam).
 *
 * This math lived in THREE files with identical bodies: `meanEnergy`/`meanDb` in
 * build-composition-edits.ts, `meanDb` in tau-suspect-seam.ts, and `meanDb` in
 * the old tau-energy-cut.ts, each with its own `dB` scalar. The build's loud-edge slide is
 * correct "by construction" only while it measures an edge the SAME way the seam
 * lint that defines the flag does — three independent copies of that measurement
 * is exactly how the two silently drift apart. One definition here keeps them
 * locked: change the window math once and both sides move together.
 *
 * What counts as loud and as quiet goes with the track's own voice (`loudDb`, `quietDb`). As fixed levels they
 * found 4 cuts through a sound on an episode and 141 on the same one 15 dB louder: the audio had been measured,
 * not the cuts. Every reader of the two asks here: the lints, the build, the report on a pause.
 *
 * Foundation module at the lib root: build cannot import `lib/audio/*` directly
 * (concern boundary, eslint.config.ts), so the primitive both sides need lives
 * here, above the boundary, next to the other shared numeric helpers.
 */

/** dB — on a track at the normal level (VOICE_DB), at or above this is loud: a voice, or a sound you hear cut.
 *  For a track, ask `loudDb`. */
export const LOUD_DB = -40;
/** dB — likewise, at or under this is quiet: an edge may land here. For a track, ask `quietDb`. */
export const QUIET_DB = -45;
/** dB — where no spot within reach is quiet (`quietDb`) and no dip goes under the track's floor, an
 *  edge may go to the local minimum of the level when that is at least this far under the peak of
 *  the word at the cut: deep enough that the cut sits in the trough between sounds, not on one
 *  (an edit that is 15 dB down from the word body reads as a gap to the ear). */
export const DIP_DB = 15;

/** Amplitude (linear RMS, ~0..1) → dBFS. The +1e-12 floors digital silence at
 *  ~-240 dB instead of -Infinity, so a fully silent window has a finite level. */
export const dbFromAmp = (amp: number): number => 20 * Math.log10(amp + 1e-12);

/** dB — how loud the voice is (`voiceDb`) on a track at the level LOUD_DB and QUIET_DB were set by ear on. */
const VOICE_DB = -16.5;
/** dB — a voice this near VOICE_DB is at it: the two levels are not known more exactly than this. */
const SAME_LEVEL_DB = 1;
/** dB — a voice is a frame no more than this under the average of such frames. */
const SPEECH_GATE_DB = 10;
/** Frames of voice, 10 s at 100 Hz: with less, the level of the voice is not known. */
const ENOUGH_FRAMES = 1000;
/** dB — the farthest the two levels go from where they were set: a microphone nobody talks into has no voice. */
const FARTHEST_DB = 20;

type Envelope = Float64Array | readonly number[];

/**
 * How loud the voice is on a track: the average power of the frames within SPEECH_GATE_DB of that average, so
 * neither the silence nor the other speaker's bleed counts, however much of it there is. The same recording 15 dB
 * louder gives a number 15 dB higher. Undefined where there is too little voice to say.
 */
function voiceDb(rms: Envelope): number | undefined {
  let gate = 0, power = 0;
  for (let pass = 0; pass < 8; pass++) {
    let sum = 0, n = 0;
    for (const x of rms) if (x > 0 && x * x >= gate) { sum += x * x; n++; }
    if (n < ENOUGH_FRAMES) return undefined;
    const now = sum / n;
    if (Math.abs(now - power) < 1e-4 * now) break;
    [power, gate] = [now, now * 10 ** (-SPEECH_GATE_DB / 10)];
  }
  return 10 * Math.log10(power);
}

/** Per envelope: one is never written once made, and the lint asks at every cut. */
const shifts = new WeakMap<Envelope, number>();
/** dB — how much louder than normal this track's voice is. 0 at the normal level, and where the voice is not known. */
export function levelShift({ rms }: { rms: Envelope }): number {
  let by = shifts.get(rms);
  if (by === undefined) {
    const off = (voiceDb(rms) ?? VOICE_DB) - VOICE_DB;
    by = Math.abs(off) <= SAME_LEVEL_DB ? 0 : Math.max(-FARTHEST_DB, Math.min(FARTHEST_DB, off));
    shifts.set(rms, by);
  }
  return by;
}
/** dB — at or above this the track is loud (LOUD_DB, moved with the track's own voice). */
export const loudDb = (e: { rms: Envelope }): number => LOUD_DB + levelShift(e);
/** dB — at or under this the track is quiet (QUIET_DB, moved likewise). */
export const quietDb = (e: { rms: Envelope }): number => QUIET_DB + levelShift(e);

/** A window into a track's precomputed RMS envelope. `hz` is the envelope's
 *  sample rate, so `round(t * hz)` indexes the sample at source time `t` (s).
 *  Both `TrackE` (build) and `TrackEnergy` (audio) satisfy this structurally. */
export interface EnergyWindow<C extends number = number> {
  rms: Float64Array;
  hz: number;
  /** Type-only: the clock `rms` is indexed by (TrackT for a speaker's own recording). Never
   *  set at runtime. When an envelope declares it, `meanAmp`/`meanDb` accept only times on
   *  that clock — reading a track's envelope at a sequence time is a silence bug that shipped once. */
  readonly clock?: C;
}

/** Root-mean-square amplitude over [t0,t1] (linear, ~0..1). Empty window → 0.
 *  Compare against a linear threshold; for a level in dB use `meanDb`. */
export function meanAmp<C extends number = number>(e: EnergyWindow<C>, t0: NoInfer<C>, t1: NoInfer<C>): number {
  const lo = Math.max(0, Math.round(t0 * e.hz));
  const hi = Math.min(e.rms.length - 1, Math.round(t1 * e.hz));
  let s = 0,
    n = 0;
  for (let i = lo; i <= hi; i++) {
    s += e.rms[i] * e.rms[i];
    n++;
  }
  return n ? Math.sqrt(s / n) : 0;
}

/** The envelope sample a time falls on. Times reach a lint through clock arithmetic, so the
 *  same instant comes out a few 1e-13 s apart from one document state to the next (a spread
 *  upstream is enough); on a half-sample boundary a bare round then picks a different sample
 *  and a borderline cut flips. Rounding to the microsecond first makes the answer the instant's. */
export const sampleAt = (t: number, hz: number): number => Math.round(Math.round(t * 1e6) * (hz / 1e6));

/** Mean energy over [t0,t1] in dB — the level the audible-cut lints and the
 *  build's notch search both measure an edge with. */
export function meanDb<C extends number = number>(e: EnergyWindow<C>, t0: NoInfer<C>, t1: NoInfer<C>): number {
  return dbFromAmp(meanAmp(e, t0, t1));
}
