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

import type { CompT, RefT } from "../clock-types.js";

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
      dur: number;
      gain: number;
      speed: number;
      text: string;
      playable: true;
    }
  | { type: "silence"; outStart: CompT; outEnd: CompT; dur: number; playable: true }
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
