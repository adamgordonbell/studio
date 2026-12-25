// client/edge-keys.ts — which clip edge ↑ ↓ go to, and where ← → move it.
//
// In: the segments, the edge now, the playhead, the recording's words. Out: an edge, or a source
// time. A string is why there is none. Must not know: keys, the page, the store, or how a move is saved.

import { earlier, later, plus } from "../lib/clock-types.js";
import type { CompT, RefT } from "../lib/clock-types.js";
import { isSped } from "../lib/fst/sped-clips.js";
import { keptAt, type ViewSegment } from "../lib/fst/types.js";
import { outwardRoom, TRIM_MIN, type Edge, type EdgeAt, type TrimView } from "./trim-drag.js";

export interface PickedEdge { tauId: string; edge: Edge }

/** one ⌥ arrow: about a video frame */
export const HAIR = 0.03;
/** a word edge this close to where the edge is counts as here */
const HERE = 0.025;
/** what a nudge always leaves of a clip, so that it never removes one */
const LEAVES = TRIM_MIN + 0.02;

/** The edge of a clip on the composition. */
export function edgeComp(segs: readonly ViewSegment[], at: EdgeAt): CompT {
  const s = keptAt(segs, at.segIdx);
  return at.edge === "start" ? s.outStart : s.outEnd;
}

/** The next clip edge that way: from the picked one, else from the playhead. Both sides of a cut
 *  are stops, the left clip's end first. Null past the last. */
export function nextEdge(segs: readonly ViewSegment[], from: PickedEdge | null, head: CompT, dir: 1 | -1): (PickedEdge & EdgeAt) | null {
  const stops = segs.flatMap((s, segIdx) => (s.type === "kept" && !isSped(s) ? (["start", "end"] as const).map((edge) => ({ tauId: s.tauId, edge, segIdx })) : []));
  const at = from ? stops.findIndex((p) => p.tauId === from.tauId && p.edge === from.edge) : -1;
  if (at >= 0) return stops[at + dir] ?? null;
  const ahead = (p: EdgeAt): boolean => (edgeComp(segs, p) - head) * dir > 1e-3;
  return (dir > 0 ? stops.find(ahead) : stops.filter(ahead).at(-1)) ?? null;
}

/** Where one arrow takes the edge from `now`: the next word end for a clip's end, the next word
 *  start for its start, or HAIR when `fine`. Outward it stops where a drag does. */
export function nudge(v: Pick<TrimView, "segs" | "collapse" | "refClips">, at: EdgeAt, now: RefT, dir: 1 | -1, words: readonly { t: number; e: number }[], fine: boolean): RefT | string {
  const s = keptAt(v.segs, at.segIdx), end = at.edge === "end", outward = end === dir > 0;
  const room = outwardRoom(v, at.segIdx, at.edge);
  const lo = end ? plus(s.sourceStart, LEAVES) : room, hi = end ? room : plus(s.sourceEnd, -LEAVES);
  const past = (t: number): boolean => (t - now) * dir > HERE;
  let by = dir * HAIR;
  if (!fine) {
    const gaps = words.map((w) => (end ? w.e : w.t)).filter(past).map((t) => t - now);
    if (gaps.length) by = gaps.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a));
    else if (outward) by = room - now;
    else return "no more words that way; ⌥ arrow moves a hair";
  }
  const to = later(lo, earlier(hi, plus(now, by)));
  if (past(to)) return to;
  return outward ? "nothing more to bring back on that side" : "that is all but the whole clip: click it and press Delete to remove it";
}
