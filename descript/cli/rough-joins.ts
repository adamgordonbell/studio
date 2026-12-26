/**
 * cli/rough-joins.ts — the warning about an edit's new joins, for a command that is about to save it.
 *
 * In: the project as it is and as edited in memory, and the composition. Out: the lines to print. The levels
 * come from the audio already on this machine; nothing is downloaded for a warning, and where a track's audio
 * is not here that is what the lines say. It never stops the command it warns for.
 */
import fs from "node:fs";
import { audioSlotPath } from "../lib/audio-cache-dir.js";
import { resolveTrackEnergyAsync, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { roughJoinLines, roughJoins, type RoughJoin } from "../lib/lint/rough-joins.js";
import type { ResolvedProject } from "../lib/types.js";

/** Each track's level, for those whose audio is on this machine: the check says which are not. */
const tracksHere = (project: ResolvedProject): Promise<TrackEnergy[]> =>
  resolveTrackEnergyAsync(project, { fetcher: (guid) => { const file = audioSlotPath(guid); return fs.existsSync(file) ? Promise.resolve(file) : Promise.reject(new Error("not on this machine")); } });

export async function newRoughJoins(before: ResolvedProject, after: ResolvedProject, comp: string, projectId: string): Promise<{ lines: string[]; joins: RoughJoin[]; tracks: TrackEnergy[] }> {
  try {
    const tracks = await tracksHere(before), found = roughJoins(before, after, comp, { tracks, projectId });
    return { lines: roughJoinLines(found), joins: found.joins, tracks };
  } catch (e) {
    return { lines: [`rough joins: not checked (${(e as Error).message})`], joins: [], tracks: [] };
  }
}
