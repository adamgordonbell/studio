/**
 * active-windows.ts — the parts of a recording that a retake-cleaned composition still plays.
 *
 * In: a recording's mediaRef id and the project's compositions. Out: the windows of it a line may
 * be matched in, or null for all of it. Knows nothing of the draft.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, ResolvedComposition } from "../types.js";

interface TimeWindow { start: number; end: number }

/**
 * The compositions that have a struck (blocked) clip of the recording: they are what turns the
 * windows on. Written for a full-length composition a retake pass had cleaned, but any struck clip
 * in any composition does it, and the tape no composition plays is then not searched. So whoever
 * filters by the windows has to name these.
 */
export function struckIn(mediaRefId: string, compositions: readonly ResolvedComposition[]): string[] {
  return compositions
    .filter((c) => c.sourceRefs.has(mediaRefId) && c.taus.some((t) => t.isBlocked && t.audioSegment?.mediaRefId === mediaRefId))
    .map((c) => c.composition.name ?? "(unnamed)");
}

/**
 * Get active (non-blocked) time windows for a mediaRef from compositions.
 *
 * If any composition references this mediaRef and has blocked taus for it,
 * returns the windows of non-blocked taus. This lets the matching pipeline
 * skip regions that a retake-cleaning pass has already marked as bad takes.
 *
 * Returns null if no composition references this mediaRef, or if none have
 * blocked taus (no filtering needed).
 */
export function getActiveWindows(
  mediaRefId: string,
  compositions: ResolvedComposition[],
): TimeWindow[] | null {
  // Find compositions that reference this mediaRefId
  const relevant = compositions.filter((c) => c.sourceRefs.has(mediaRefId));
  if (relevant.length === 0) return null;

  if (struckIn(mediaRefId, compositions).length === 0) return null;

  // Build windows from non-blocked taus' audioSegment offset+duration
  const windows: TimeWindow[] = [];
  for (const rc of relevant) {
    for (const tau of rc.taus) {
      const seg = tau.audioSegment;
      if (seg?.mediaRefId === mediaRefId && !tau.isBlocked) {
        windows.push({ start: seg.offset, end: seg.offset + seg.duration });
      }
    }
  }

  if (windows.length === 0) return null;

  // Sort and merge overlapping windows
  windows.sort((a, b) => a.start - b.start);
  const merged: TimeWindow[] = [windows[0]];
  for (let i = 1; i < windows.length; i++) {
    const prev = merged[merged.length - 1];
    if (windows[i].start <= prev.end) {
      prev.end = Math.max(prev.end, windows[i].end);
    } else {
      merged.push(windows[i]);
    }
  }

  return merged;
}

/**
 * Filter alignment words to only those whose midpoint falls within a time window.
 */
export function filterAlignmentByWindows(
  alignment: AlignmentWord<RefT>[],
  windows: TimeWindow[],
): AlignmentWord<RefT>[] {
  return alignment.filter((w) => {
    const mid = (w.startTime + w.endTime) / 2;
    return windows.some((win) => mid >= win.start && mid <= win.end);
  });
}
