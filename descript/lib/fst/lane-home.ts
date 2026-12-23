/**
 * fst/lane-home.ts — the composition or track a recorded lane was made on, in the live project.
 *
 * A lane in the action log (`AppliedLane`) names its composition or its track. The name is tried
 * first. When the lane has no name, or nothing carries it any more (a rename), the home is the
 * first composition or track with a clip on the lane's ref. Undefined when there is none: each
 * undo path says so in its own words.
 */

import type { ResolvedComposition, ResolvedProject, ResolvedTrack } from "../types.js";
import type { AppliedLane } from "./action-log.js";
import { trackSpeakerName } from "../address.js";

/** The composition a lane's bands were made in. */
export function laneComp(project: ResolvedProject, lane: Pick<AppliedLane, "comp" | "refId">): ResolvedComposition | undefined {
  return (
    (lane.comp && project.compositions.find((c) => c.composition.name === lane.comp)) ||
    project.compositions.find((c) => c.composition.timeline?.superTau?.taus?.some((t) => t.audioSegment?.mediaRefId === lane.refId))
  );
}

/** The track a lane's bands were made on. */
export function laneTrack(project: ResolvedProject, lane: Pick<AppliedLane, "track" | "refId">): ResolvedTrack | undefined {
  return (
    (lane.track && project.tracks.find((t) => trackSpeakerName(project, t) === lane.track)) ||
    project.tracks.find((t) => t.scene.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId === lane.refId))
  );
}
