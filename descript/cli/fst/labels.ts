/**
 * labels.ts — the word, silence and noise labels of a project's tracks, as the editor reads them.
 *
 * In: a view of the project and a track's name. Out: its labels (lib/labels.ts reads and keeps the files,
 * by their stamp), and the notices for the ones that are not today's. Owns which files it has told the log about.
 * Must not know the lint or the routes.
 */
import { fillIn } from "../../lib/command-line.js";
import path from "node:path";
import { trackMeta } from "../../lib/audio/resolve-energy.js";
import type { BannerNote } from "../../lib/fst/routes.js";
import type { TrackName } from "../../lib/id-types.js";
import { asCurrent, labelsDirFor, labelsFileStamp, labelSlug, readTrackLabels, STALE_LABELS, trackNamed, type Labeling } from "../../lib/labels.js";
import { RELABEL_HINT, relabelTime } from "../../lib/relabel-hint.js";
import type { ResolvedProject } from "../../lib/types.js";

export interface Labels {
  /** The folder a project's labels are in. */
  dir(projectId: string): string;
  of(project: ResolvedProject, projectId: string, track: TrackName): Labeling | null;
  /** One for each track whose labels are not today's (`asCurrent`): none, older words, or no use. */
  notices(project: ResolvedProject, projectId: string): BannerNote[];
}

/** `pinned`: read every project's labels here (a fixture's), not in its own folder. */
export function labels(pinned?: string): Labels {
  const told = new Map<string, string | null>(); // track → the stamp of the file last logged
  const dir = (projectId: string): string => pinned ?? labelsDirFor(projectId);
  const of: Labels["of"] = (project, projectId, name) => {
    const at = dir(projectId);
    const tr = trackNamed(project, name);
    const read = tr ? readTrackLabels(project, tr.t, tr.meta, at) : null;
    const key = path.join(at, `${labelSlug(name)}#${tr?.t.scene.id ?? "?"}`);
    const stamp = labelsFileStamp(read?.file ?? null);
    if (!told.has(key) || told.get(key) !== stamp) {
      console.log(
        `labels: ${told.has(key) ? "re-read" : "read"} ${read?.file ?? key} — ${read?.tilings?.recorded.tiles.length ?? 0} tiles` +
          (read?.state === "stale" ? ` (STALE: ${STALE_LABELS})` : read?.state === "unknown-origin" ? " (does not say which tiler made it)" : "") +
          (read ? (read.tilings ? ` (0–${read.tilings.recorded.end.toFixed(1)}s)` : ` (REFUSED: ${read.refused})`) : " (NO LABELING FILE — run `just descript label`)"),
      );
      told.set(key, stamp);
    }
    return read;
  };
  return {
    dir,
    of,
    notices: (project, projectId) =>
      project.tracks.flatMap((t, i) => {
        const meta = trackMeta(project, t, i);
        const why = meta && asCurrent(of(project, projectId, meta.name)).why;
        return why ? [{ id: `labels:${labelSlug(meta.name)}`, message: fillIn(`${meta.name}: ${why} — ${RELABEL_HINT}${relabelTime(t.mediaRef.audio?.duration)}`, { project: projectId }) }] : [];
      }),
  };
}
