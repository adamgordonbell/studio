// client/marker-lane.ts — which flags the fold lane's marker strip draws, and which one a click hits.
//
// In: the panel's visible findings (PR.markers) and a map from composition time to device x.
// Out: one flag per occupied column, left to right, and the flag nearest an x.
//
// Must not know: the canvas, the scroll position, or what a click does.

import type { CompT } from "../lib/clock-types.js";

/** A finding as the problems panel publishes it. */
export interface Marker { t: CompT; err: boolean; nav: number; label: string }

/** One drawn flag: the findings that share a column. */
export interface Flag {
  x: number;
  /** how many findings it stands for */
  n: number;
  /** any of them is an error */
  err: boolean;
  /** the first one's row: what a click selects */
  nav: number;
  /** their common label, or "mixed" */
  label: string;
}

/** Column width and click radius, device px. */
const COL_W = 7;
const HIT_PX = 8;

/** `xOf` gives device x, or null for a time with no place on the lane. */
export function markerFlags(markers: readonly Marker[], xOf: (t: CompT) => number | null, width: number): Flag[] {
  const cols = new Map<number, Flag>();
  for (const m of markers) {
    const x = xOf(m.t);
    if (x === null || x < -COL_W || x > width + COL_W) continue;
    const k = Math.round(x / COL_W), f = cols.get(k);
    if (!f) cols.set(k, { x, n: 1, err: m.err, nav: m.nav, label: m.label });
    else {
      f.n++;
      f.err ||= m.err;
      if (f.label !== m.label) f.label = "mixed";
    }
  }
  return [...cols.values()].sort((a, b) => a.x - b.x);
}

export function flagAt(flags: readonly Flag[], x: number): Flag | null {
  let best: Flag | null = null, bd = Infinity;
  for (const f of flags) {
    const d = Math.abs(f.x - x);
    if (d < bd) { bd = d; best = f; }
  }
  return bd <= HIT_PX ? best : null;
}
