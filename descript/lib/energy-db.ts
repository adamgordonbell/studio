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
 * Foundation module at the lib root: build cannot import `lib/audio/*` directly
 * (concern boundary, eslint.config.ts), so the primitive both sides need lives
 * here, above the boundary, next to the other shared numeric helpers.
 */

/** dB — a track at or above this is loud: a voice, or a sound you hear cut. */
export const LOUD_DB = -40;
/** dB — a track at or under this is quiet: an edge may land here. */
export const QUIET_DB = -45;
/** dB — where no spot within reach is quiet (QUIET_DB) and no dip goes under the track's floor, an
 *  edge may go to the local minimum of the level when that is at least this far under the peak of
 *  the word at the cut: deep enough that the cut sits in the trough between sounds, not on one
 *  (an edit that is 15 dB down from the word body reads as a gap to the ear). */
export const DIP_DB = 15;

/** Amplitude (linear RMS, ~0..1) → dBFS. The +1e-12 floors digital silence at
 *  ~-240 dB instead of -Infinity, so a fully silent window has a finite level. */
export const dbFromAmp = (amp: number): number => 20 * Math.log10(amp + 1e-12);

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
