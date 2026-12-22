/**
 * clip-words.ts — what the later passes need to know of a clip besides its span: the words at its
 * edges, and the draft lines it plays. Keyed by the clip (`TauSpec`) itself.
 */

import type { ScriptSegment } from "../script.js";
import type { TauSpec } from "../store/types.js";

/** Per-spec snap metadata, kept for the merge and snap passes. `contigNext` marks
 *  a boundary that plays straight through (pinned/bridged) — no cut to snap. */
export type SnapMeta = {
  startSpeaker?: string;
  startWordOnset: number;
  /** End of the previous same-speaker source word — snap must not expand the
   * start past it (it would play that word's tail / the whole word). */
  prevWordEnd: number | null;
  endSpeaker?: string;
  /** Start of the clip's last kept word (alignment): where the search for its trailing pause begins. */
  endWordStart?: number;
  endWordOffset: number;
  nextWordStart: number | null;
  contigNext?: boolean;
};

/** Which draft segments each emitted spec plays (a spec merged across a line boundary lists both).
 *  Filled by computeBuildCompositionEdits — `descript swap` uses it to find one line's clips. */
export type SpecProvenance = Map<TauSpec, ScriptSegment[]>;
