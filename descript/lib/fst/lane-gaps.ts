/**
 * fst/lane-gaps.ts — the silent spaces between the pieces of one speaker's track.
 *
 * On a lane of the editor's source panel, a GAP is the space between two consecutive audio
 * spans. Either audio was removed there and can be brought back, or it is a spacer that must not
 * be touched. The source lane draws, hovers and drags gaps, and all three read them from here,
 * so they agree on where a gap is and on whether a gesture may change it.
 *
 * Pure: numbers in, plain objects out. All times are sequence time, plain numbers like the lane
 * spans they come from.
 */

/** What a gap in a track lane actually IS. The document renders both the same way — a
 *  gain-0 spacer with no media — which is the ambiguity behind a real desync.
 *  They are separable from the document alone by whether SOURCE ran on across the gap
 *  (client/derive.ts classifyGaps):
 *
 *    redact — silence in place. Audio was masked, so the source jumps by the gap's length.
 *             Length-preserving. Restoring it is safe and meaningful: there IS audio under it.
 *    insert — a spread spacer. Source is continuous across the gap; nothing was removed.
 *             LENGTH-CHANGING. There is no audio under it to restore, and shrinking one side
 *             of a spread pair desyncs the two speakers permanently.
 *    unknown — neither shape (a hand-resized spacer), or the gap has no audio seg on one
 *             side. Treated as locked: if we can't prove audio was removed, we don't offer
 *             to bring it back. */
export type GapKind = "redact" | "insert" | "unknown";

/** Seconds: spans closer together than this have no gap worth showing or dragging into. */
export const LANE_GAP_MIN_S = 0.02;

export interface LaneGap {
  /** where the audio before it stops */
  start: number;
  /** where the audio after it begins */
  end: number;
  kind: GapKind;
  /** May a gesture bring audio back here? True only for a redact. False is the whole lock: the
   *  lane then offers no reveal, no ✕ and no drag into the gap. */
  restorable: boolean;
}

/**
 * The gaps of one lane: gap g lies between `spans[g]` and `spans[g + 1]`, so there is one fewer
 * than there are spans. Spans that touch still give an entry (start = end); a caller leaves out
 * the ones narrower than LANE_GAP_MIN_S itself. `spans` is in time order and `kinds` runs
 * parallel to the gaps. A gap with no kind is "unknown".
 */
export function laneGaps(spans: [number, number][], kinds: GapKind[] | undefined): LaneGap[] {
  return spans.slice(1).map((next, g) => {
    const kind = kinds?.[g] ?? "unknown";
    return { start: spans[g][1], end: next[0], kind, restorable: kind === "redact" };
  });
}

/** Has a dragged cut line moved into the gap beside it (which brings audio back) rather than into
 *  the audio (which silences it)? `gapDir` is the side the gap is on: 1 right of the cut, -1 left,
 *  0 when there is none to drag into. */
export function dragIntoGap(d: { cut: number; pos: number; gapDir: number }): boolean {
  return (d.gapDir > 0 && d.pos > d.cut + 1e-6) || (d.gapDir < 0 && d.pos < d.cut - 1e-6);
}
