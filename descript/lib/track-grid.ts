/**
 * track-grid.ts — the grid track cuts sit on, so the roll-up's energy stays in step with its words.
 */

/** Track cuts and inserted silences sit on this grid (seconds). The app's roll-up lays each
 *  track's energy out clip by clip at 10 Hz and truncates every clip to whole samples
 *  (docs/app-rollup.md, "Energy drift"), so a clip whose length is not a multiple of 0.1 s
 *  pushes the energy that fraction ahead of the words for the rest of the track. A spread
 *  batch makes hundreds of clips: on a real episode that was ~15 s of drift, and the merge, judging
 *  loudness from the wrong audio, dropped 130 more solo words from the sequence text. On the
 *  grid nothing is truncated — in our merge or in the app's. */
export const TRACK_GRID = 0.1;

/** `x` on the grid when it is within float noise of a grid point (so `trunc(x * 10)` is exact). */
export const onGrid = (x: number): number => {
  const k = Math.round(x / TRACK_GRID);
  return Math.abs(x - k * TRACK_GRID) < 1e-6 ? k / 10 : x;
};
