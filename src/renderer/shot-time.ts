// The clock of a word-synced shot (src/compiler/shot-sync.ts). Here, not there, so the renderer
// bundle can use it without pulling in node modules.

/** One sync point, relative to the shot: at atMs into the shot, show the clip's srcMs. */
export interface SyncPoint {
  atMs: number;
  srcMs: number;
}

/**
 * Where in the clip to be at msIntoShot. Before the first point: play into it at 1x, so the shot starts at the
 * clip's second (first.srcMs - first.atMs), or holds the clip's first frame until 1x from there reaches the point
 * when that is before 0. A shot whose start moves (a seam snap, a pad) still lands on its point and shows the
 * clip as it was then, never a fast-forward from the clip's start. Between points: hold, then 1x into the next
 * (sped up if it can't fit). After the last: play on at 1x.
 */
export function syncedSourceMs(points: SyncPoint[], msIntoShot: number): number {
  const sorted = [...points].sort((a, b) => a.atMs - b.atMs);
  if (!sorted.length) return Math.max(0, msIntoShot);
  const first = sorted[0];
  if (msIntoShot < first.atMs) return Math.max(0, first.srcMs - (first.atMs - msIntoShot));
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (msIntoShot >= b.atMs) continue;
    if (msIntoShot <= a.atMs) return a.srcMs;
    const span = b.atMs - a.atMs;
    const need = Math.max(0, b.srcMs - a.srcMs);
    if (need >= span) return a.srcMs + ((msIntoShot - a.atMs) / span) * need; // faster than 1x
    const playFrom = b.atMs - need; // hold, then 1x into b
    return msIntoShot < playFrom ? a.srcMs : a.srcMs + (msIntoShot - playFrom);
  }
  const last = sorted[sorted.length - 1];
  return last.srcMs + Math.max(0, msIntoShot - last.atMs);
}
