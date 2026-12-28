/**
 * Folded Source Timeline — view-segment types.
 *
 * A composition's taus, after step-0 filtering, become an ordered list of
 * ViewSegments: the playable ones (kept / silence) carry composition time;
 * the structural markers between two consecutive kept clips (visible-cut /
 * collapsed-skip / source-change / jump) are non-playable and occupy only
 * view-x width. This mirrors fst.py's `derive()` exactly (the parity target).
 *
 * See docs/folded-source-timeline.md.
 */

import type { CompT, PlayDur, RefT } from "../clock-types.js";

export type ViewSegment =
  | {
      type: "kept";
      tauId: string;
      sourceId: string;
      srcName?: string;
      sourceStart: RefT;
      sourceEnd: RefT;
      /** Pre-snap edit boundaries: the alignment edges of this clip's first/last
       *  kept word. snap/carry moved the actual sourceStart/sourceEnd off these,
       *  so the gap from the clip edge to here is exactly what our layers added.
       *  Optional — filled by the viewer's /segments handler from the comp's own
       *  words; undefined when no kept word lands in the clip. */
      rawStart?: RefT;
      rawEnd?: RefT;
      outStart: CompT;
      outEnd: CompT;
      gain: number;
      speed: number;
      text: string;
      playable: true;
    }
  | { type: "silence"; tauId: string; outStart: CompT; outEnd: CompT; dur: PlayDur; playable: true }
  /** A struck clip. It takes no composition time (`at` is the point it was struck from), so nothing
   *  maps a time into it; `drawn` is the seconds of room it is given on screen, what it would play. */
  | { type: "struck"; tauId: string; at: CompT; drawn: PlayDur; text: string; playable: false }
  | { type: "visible-cut"; sourceId: string; sourceStart: RefT; sourceEnd: RefT; playable: false }
  | {
      type: "collapsed-skip";
      sourceId: string;
      sourceStart: RefT;
      sourceEnd: RefT;
      duration: number;
      playable: false;
    }
  | { type: "source-change"; fromSourceId: string; toSourceId: string; toName?: string; playable: false }
  | { type: "jump"; sourceId: string; fromSourceTime: RefT; toSourceTime: RefT; playable: false };

export type PlayableSegment = Extract<ViewSegment, { playable: true }>;
/** A clip of a recording. */
export type KeptSegment = Extract<ViewSegment, { type: "kept" }>;
/** Removed material between two clips, drawn as grey waveform or as a skip marker. */
export type RemovedSegment = Extract<ViewSegment, { type: "visible-cut" | "collapsed-skip" }>;
/** The kinds that are a stretch of a recording: only these have `sourceStart` and `sourceEnd`. */
export type SourcedSegment = KeptSegment | RemovedSegment;

export const isSourced = (s: ViewSegment): s is SourcedSegment => s.type === "kept" || s.type === "visible-cut" || s.type === "collapsed-skip";

/** The clip at `i`, for a gesture that began on one. */
export function keptAt(segs: readonly ViewSegment[], i: number): KeptSegment {
  const s = segs[i];
  if (s?.type !== "kept") throw new Error(`segment #${i} of ${segs.length} is not a clip`);
  return s;
}

/** The recording a segment is on; null for a silence, a source change, or no segment. */
export const segRef = (s: ViewSegment | undefined): string | null => (s && "sourceId" in s ? s.sourceId : null);
