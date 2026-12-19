/**
 * fst/rejoin.ts — join a track clip back together after its silence is undone.
 *
 * Silencing a word on a track splits its clip in three (audio, gain:0 spacer, audio). Undoing
 * it puts the audio back in place of the spacer, which leaves three clips flush in the
 * recording where there was one. Left that way the track gains clips with every fix-and-undo,
 * and the roll-up, which lays out energy clip by clip (`Math.trunc(duration * 10)` samples
 * each), no longer sees the layout it saw before the fix and merges the sequence text
 * differently. So the pieces are joined again, by the lossless rule `merge-contiguous` uses,
 * and the joined clip gets back the duration it had to the last bit (`AppliedLane.host`), not
 * `end - offset`.
 *
 * Both undo paths use this: the command line (`rejoinRestoredEdits`, cli/revert.ts) and the
 * editor's ⌘Z / ⌘⇧Z / ↩ (`computeEditorRevert`, lib/fst/editor-revert.ts).
 */

import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../lint/rules/tau-contiguous-split.js";
import type { ResolvedProject, Tau } from "../types.js";
import type { Edit } from "../store/types.js";
import type { Band } from "./action-log.js";

/** A clip as it stood before a silence split it: `AppliedLane.host`. */
export interface HostClip {
  offset: number;
  duration: number;
}

/** What an undo restored on one track ref: the bands that are audible again, and the clip
 *  they were silenced out of, when the row recorded it. */
export interface RestoredBands {
  refId: string;
  bands: Band[];
  host?: HostClip;
}

export interface RejoinOptions {
  /** More clips this ref is known to have been, from other rows of the log. Only used to
   *  pick how far a join reaches and to give a join that recreates one of them its exact
   *  duration back; they never join anything on their own. */
  hosts?: { refId: string; host: HostClip }[];
  /** Tau ids another live row of the log addresses by id. A join removes every piece but the
   *  first, so a run holding one of these is left split: the undo is still right, the row
   *  that names the piece stays revertible. */
  pinned?: Set<string>;
}

/** Band overlap tolerance (s), as in revert.ts. */
const EPS = 5e-3;
/** Tolerance for "this piece lies inside that clip": float residue of offset + duration. */
const EDGE = 1e-6;

const spanOf = (t: Tau): [number, number] | null => {
  const a = t.audioSegment;
  return a?.offset != null && a.duration != null ? [a.offset, a.offset + a.duration] : null;
};

/**
 * The edits that join, on each track, the flush pieces holding a restored band.
 *
 * How far a join reaches: the smallest recorded clip (`host`) around the restored bands whose
 * edges no piece of the run straddles; the pieces inside it are joined, the rest of the run is
 * left as it was (a flush split the silence did not make is not the undo's to remove). With
 * no recorded clip that fits (rows recorded before `host`), the whole flush run, as before.
 *
 * Track clips are what the sequence's alignment points at: the caller owes a
 * `rebuildSequenceAlignment` after these edits.
 */
export function rejoinEdits(project: ResolvedProject, restored: RestoredBands[], opts: RejoinOptions = {}): Edit[] {
  const edits: Edit[] = [];
  for (const track of project.tracks) {
    const ref = track.mediaRef.id;
    const mine = restored.filter((r) => r.refId === ref);
    const bands = mine.flatMap((r) => r.bands);
    if (bands.length === 0) continue;
    const taus: Tau[] = track.scene.timeline.superTau.taus;
    const anchored = anchoredTauIds(track.scene.timeline);
    const byId = new Map(taus.map((t) => [t.id, t]));
    // the row's own clip first: on a tie in width it is the one to trust
    const hosts: HostClip[] = [
      ...mine.flatMap((r) => (r.host ? [r.host] : [])),
      ...(opts.hosts ?? []).filter((h) => h.refId === ref).map((h) => h.host),
    ];
    for (const run of contiguousRuns(taus, anchored).runs) {
      const pieces = run.tauIds.map((id) => byId.get(id)!);
      const hit = bands.filter(([b0, b1]) =>
        pieces.some((p) => {
          const s = spanOf(p);
          return !!s && s[0] < b1 - EPS && s[1] > b0 + EPS;
        }),
      );
      if (hit.length === 0) continue;
      const lo = Math.min(...hit.map((b) => b[0]));
      const hi = Math.max(...hit.map((b) => b[1]));
      let chosen = pieces;
      let host: HostClip | undefined;
      const windows = hosts
        .filter((h) => h.offset <= lo + EPS && h.offset + h.duration >= hi - EPS)
        .map((h, i) => ({ h, i }))
        .sort((x, y) => x.h.duration - y.h.duration || x.i - y.i);
      for (const { h } of windows) {
        const w0 = h.offset;
        const w1 = h.offset + h.duration;
        const inside = pieces.filter((p) => {
          const s = spanOf(p)!;
          return s[0] >= w0 - EDGE && s[1] <= w1 + EDGE;
        });
        const straddles = pieces.some((p) => {
          const s = spanOf(p)!;
          return s[0] < w1 - EDGE && s[1] > w0 + EDGE && !(s[0] >= w0 - EDGE && s[1] <= w1 + EDGE);
        });
        if (straddles) continue;
        chosen = inside;
        host = h;
        break;
      }
      if (chosen.length < 2) continue;
      if (opts.pinned && chosen.some((p) => opts.pinned!.has(p.id))) continue;
      // The joined clip's text is its pieces' texts end to end, except that a piece with no
      // words carries a lone "\n" (every clip must have some text), which was never part of
      // the transcript: left in, each undone silence would add a blank paragraph.
      const said = chosen.map((p) => p.text?.string ?? "").filter((t) => t.trim() !== "");
      for (const e of buildMergeContiguousEdits(chosen, anchored)) {
        if (e.type === "replaceTau" && e.newTaus?.length === 1) {
          const n = e.newTaus[0];
          n.text = said.length ? said.join("") : "\n";
          // …and its duration is the one the clip had before it was split, when that is the
          // clip this join recreates: the same start and end get the same bits back.
          const was = [host, ...hosts].find(
            (h) => h && h.offset === n.offset && Math.abs(h.offset + h.duration - ((n.offset ?? 0) + (n.duration ?? 0))) < 1e-9,
          );
          if (was) n.duration = was.duration;
        }
        edits.push(e);
      }
    }
  }
  return edits;
}
