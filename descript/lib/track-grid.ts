/**
 * track-grid.ts — the 0.1 s grid the spread's inserts sit on.
 */

/** The spread (lib/spread-edits.ts) puts its inserts on this grid (seconds) and rounds their
 *  length up to it, so a spread an hour away shifts everything after it by whole steps and the
 *  crosstalk scan points stay where they were (lib/lint/rules/tau-crosstalk.ts). Where the clip
 *  it splits is on the grid too, the pieces are whole tenths, which the app's own roll-up
 *  (`trunc(duration * 10)` energy samples per clip, docs/app-rollup.md "Energy") reads without
 *  drift.
 *
 *  Silences and cuts are NOT on this grid: they are laid exactly where asked, and our roll-up
 *  places energy at its true time, so they move nothing far from themselves. */
export const TRACK_GRID = 0.1;

/** `x` on the grid when it is within float noise of a grid point (so `trunc(x * 10)` is exact). */
export const onGrid = <T extends number>(x: T): T => {
  const k = Math.round(x / TRACK_GRID);
  return Math.abs(x - k * TRACK_GRID) < 1e-6 ? (k / 10) as T : x;
};
