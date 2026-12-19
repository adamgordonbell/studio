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

/** The shortest piece a cut leaves (about one frame); the same number as `MIN_TRIM_DUR`. */
const MIN_PIECE = 0.02;

/**
 * Silences asked for inside one clip `[lo, hi]`, moved onto the grid: `cuts` (sorted, apart)
 * are changed in place. Each side grows OUTWARD to a grid point (0.1 s from the clip's start)
 * when only silence lies there, so the pieces are whole tenths and the roll-up's energy
 * layout does not move. A side stays exactly where it was asked for when growing would
 *   - take sound from a word that is being kept (in running speech there is no room, and
 *     moving inward instead would leave the start or end of the silenced word audible),
 *   - meet the next cut (two silences asked for apart stay two, each undoable alone), or
 *   - reach the clip's own edge (the undo finds a silence by the audio on both sides of it).
 */
export function snapCutsOutward(
  cuts: { s0: number; s1: number }[],
  lo: number,
  hi: number,
  words: readonly { word?: string; startTime: number; endTime: number }[] | undefined,
): void {
  const kept = (words ?? []).filter((w) => w.word && w.endTime > lo && w.startTime < hi);
  const hitsKept = (x0: number, x1: number, c: { s0: number; s1: number }) =>
    kept.some((w) => {
      const mid = (w.startTime + w.endTime) / 2;
      return (mid < c.s0 || mid > c.s1) && w.startTime < x1 - 1e-6 && w.endTime > x0 + 1e-6;
    });
  const at = (k: number) => Math.min(hi, lo + k / 10);
  const room = TRACK_GRID + MIN_PIECE;
  for (let i = 0; i < cuts.length; i++) {
    const c = cuts[i], asked = { ...c };
    const g0 = at(Math.floor((c.s0 - lo) / TRACK_GRID + 1e-6));
    const g1 = at(Math.ceil((c.s1 - lo) / TRACK_GRID - 1e-6));
    const prevEnd = i > 0 ? cuts[i - 1].s1 : -Infinity; // already grown
    const nextStart = i + 1 < cuts.length ? cuts[i + 1].s0 - TRACK_GRID : Infinity; // may yet grow
    // An edge already on a grid point but for float residue (a redo asks for the span the undo
    // gave back, whose end is offset + duration, 125.70000000000002 for 125.7) is that point, to
    // the bit: left as asked, the redo's pieces were off by an ulp from the silence's.
    if (Math.abs(g0 - c.s0) <= 1e-9) c.s0 = g0;
    if (Math.abs(g1 - c.s1) <= 1e-9) c.s1 = g1;
    if (g0 < c.s0 && g0 > lo + MIN_PIECE && g0 > prevEnd + room && !hitsKept(g0, asked.s0, asked)) c.s0 = g0;
    if (g1 > c.s1 && g1 < hi - MIN_PIECE && g1 < nextStart - room && !hitsKept(asked.s1, g1, asked)) c.s1 = g1;
  }
}
