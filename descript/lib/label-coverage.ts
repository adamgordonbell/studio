/**
 * label-coverage.ts — "is this labeling truncated?", the one predicate.
 *
 * Deliberately PURE (no node builtins, no imports): the browser bundle needs this too.
 * `lib/labels.ts` can't hold it — that module opens files (`fs`/`zlib`) at import time, so
 * esbuild can't put it in the client. The client already imports node-free `lib/` modules
 * (`doc-helpers`, `hash-doc`, `pick-comp`, …); this joins them.
 *
 * WHY IT'S SHARED. Two places ask the question against two different yardsticks:
 *
 *   - the FST source lane (client/widgets/source-lane.ts) measures a track's last tile
 *     against `srcExtent` — the max `sourceEnd` over the ref's kept comp segs. That's a
 *     COMPOSITION-derived number, so it drifts as edits land, and a healthy labeling
 *     routinely reads a second or two short of it.
 *   - the server-side consumers (spread anchors, tau-filler, remove-fillers, the
 *     `ensureLabels` freshness check) measure against `mediaRef.audio.duration` — the
 *     track's own media length.
 *
 * The second yardstick can be judged tightly, because a labeling always tiles the WHOLE
 * track: `python/tile.py`'s `_stitch(tiles, dur)` pads the tail out to the audio duration
 * with a silence tile, so a well-formed file's last tile ends AT the track length.
 * Trailing silence is tiled, not omitted — a quiet outro can't read as truncation.
 * (`test/labels-coverage.test.ts` pins that.)
 *
 * They still share ONE threshold, set by the looser yardstick. Two hand-tuned numbers
 * drifting apart is the same class of bug as the one this whole guard exists to catch,
 * and the cost of being wrong is asymmetric: the server consumers REFUSE (throw / skip a
 * track), so a false positive there blocks real work, while the client's is a header note.
 * Standardising on the permissive number costs nothing in detection — the case that
 * motivated all of this was 20:00 of a 2:22:53 episode, a 7373s shortfall against ~86s of
 * slack.
 */

/** Absolute slack floor. Tuned empirically against the FST source lane, where a healthy
 *  labeling sits ~1.4s shy of `srcExtent`; a 1s threshold false-fired on exactly that. */
export const COVERAGE_SLACK_S = 15;
/** Proportional slack, for recordings long enough that the floor is the wrong scale.
 *  1% of a 2h23m episode is ~86s. */
export const COVERAGE_SLACK_FRAC = 0.01;

/** How far short of `duration` a labeling may stop before it counts as truncated. */
export function coverageSlack(duration: number): number {
  return Math.max(COVERAGE_SLACK_S, duration * COVERAGE_SLACK_FRAC);
}

/** The predicate. `coveredTo` is the last tile's end; `duration` is whichever yardstick
 *  the caller owns (see the module note). False when `duration` is unknown or non-positive
 *  — an unknown length must never read as a 100% shortfall. */
export function isCoverageShort(coveredTo: number, duration: number | undefined | null): boolean {
  if (!duration || !(duration > 0)) return false;
  return coveredTo < duration - coverageSlack(duration);
}
