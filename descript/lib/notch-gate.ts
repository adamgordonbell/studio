/**
 * The loud-edge breath-notch gate — the single definition of "this cut edge is
 * loud enough to soften, and a point over there clears it into a breath."
 *
 * TWO subsystems act on this ONE concept and must agree, or the build ships cuts
 * the lint then flags:
 *   - the build's cut-slide ACTION (`slideStartToNotch`/`slideEndToNotch`) slides a
 *     loud edge to a nearby point that clears the gate, so the seam is soft by
 *     construction;
 *   - the seam lint's DETECTOR (`tau-suspect-seam`) flags a loud no-breath join and
 *     reports whether a usable notch sits within reach.
 * They deliberately keep their OWN search — the build takes the nearest clearing
 * point (forward at an end, back at a start); the lint takes the deepest dip — but
 * they share the GATE: the thresholds and the `clearsNotch` predicate below. Each
 * side used to carry its own copy of both, and the build's docstring calls itself
 * correct "by construction" — true only while the two copies agreed. One place now.
 *
 * The constants are DEFAULTS. The build exposes loudDb/gainDb/reach as `--refine-*`
 * CLI flags (`resolveRefineOpts`), so knowingly retuning them lets the build's gate
 * lead the lint's fixed one; the lint is not tunable and reads these directly.
 */

import { LOUD_DB, levelShift } from "./energy-db.js";

/** The gate's two dB thresholds — all the `clearsNotch` predicate needs. The
 *  build's `RefineLoudCuts` is a structural superset (it adds the search params
 *  reach/reachScale), so it satisfies this type directly. */
export interface NotchParams {
  /** dB — an edge louder than this is worth sliding; and a landing must sit
   *  at/below this to count as real silence, not a quieter-but-still-voiced spot. */
  loudDb: number;
  /** dB — the landing must be at least this much quieter than the edge, so it
   *  reads as a breath and not merely a dip in continuous speech. */
  gainDb: number;
}

export const NOTCH_LOUD_DB = LOUD_DB; // the loud-speech floor (slide activation + the notch's quiet ceiling), on a track at the normal level
export const NOTCH_GAIN_DB = 10; // dB — how much quieter than the edge a landing must be to read as a breath
export const NOTCH_EDGE_WIN = 0.03; // s — window used to level an edge before comparing levels
export const NOTCH_REACH = 0.35; // s — default distance to search for the dip

/** The gate as it is on one track: its floor goes with the track's own voice (energy-db.ts `loudDb`). */
export const gateOn = <P extends NotchParams>(e: Parameters<typeof levelShift>[0], p: P): P => ({ ...p, loudDb: p.loudDb + levelShift(e) });

/** Does a candidate point clear the loud-edge notch relative to its edge? True
 *  when the candidate is both enough quieter than the edge (a breath, ≥ gainDb)
 *  AND quiet for its track (≤ loudDb; `gateOn`). The build slides TO the first point
 *  where this holds; the lint asks whether its deepest dip satisfies it. */
export const clearsNotch = (edgeDb: number, candDb: number, p: NotchParams): boolean =>
  edgeDb - candDb >= p.gainDb && candDb <= p.loudDb;
