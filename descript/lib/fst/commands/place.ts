/**
 * commands/place.ts — an edit that was made on another document, placed on this one by its deed.
 *
 *   in      the project, the write as it was sent, and its deed
 *   out     the edits, or that it is so already, or why it has no place here
 *   not     whether it has to be placed at all: made on this very document, the write itself is what was
 *           meant, and lib/fst/write-plan.ts plans it
 */
import { refAsSeq } from "../../clock-types.js";
import { trackById } from "../../id-types.js";
import type { ResolvedProject } from "../../types.js";
import { SPED_WHY } from "../sped-clips.js";
import { editsSpedClip } from "../sped-writes.js";
import type { WriteRequest } from "../write-request.js";
import type { Deed } from "./command.js";
import { conflict, locate, type Located } from "./locate.js";
import { undoing } from "./take-back.js";
import { laneOf, partsIn } from "./tape.js";

export function place(project: ResolvedProject, does: Exclude<Deed, { kind: "revert" }>, compName: string | undefined): Located {
  const found = locate(project, does, new Map(), undoing);
  if (found.is !== "once") return found;
  return heardAt(project, does).some((r) => editsSpedClip(r, found.edits, project, compName)) ? conflict(SPED_WHY) : found;
}

/** What `editsSpedClip` asks by, at the times this document has: those of the write itself are another's. */
function heardAt(project: ResolvedProject, does: Exclude<Deed, { kind: "revert" }>): WriteRequest[] {
  if (!("track" in does)) return [{ kind: "edit", edit: { op: "remove-taus", comp: does.comp, tauIds: [] } }]; // its clips say so themselves
  const track = project.tracks.find((t) => t.scene.id === does.track);
  if (!track) return [];
  const { recorded } = laneOf(track);
  return does.bands.flatMap((b) => partsIn(recorded, b)).map(({ at }) => ({ kind: "silence-range", range: { track: trackById(track.mediaRef.id), s0: refAsSeq(at.from), s1: refAsSeq(at.to) } }));
}
