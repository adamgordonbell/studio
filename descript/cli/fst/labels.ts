/**
 * labels.ts — the word, silence and noise labels of a project's tracks, as the editor reads them.
 *
 * In: a view of the project and a track's name. Out: its labels (lib/labels.ts reads and keeps the files,
 * by their stamp), and the notices for one that is cut short. Owns which files it has told the log about.
 * Must not know the lint or the routes.
 */
import path from "node:path";
import { trackMeta } from "../../lib/audio/resolve-energy.js";
import type { BannerNote } from "../../lib/fst/routes.js";
import type { TrackName } from "../../lib/id-types.js";
import { labelCoverage, labelsDirFor, labelsFileStamp, labelSlug, readLabelFile, RELABEL_HINT, trackLabelFile, trackNamed, type TileLabel } from "../../lib/labels.js";
import type { ResolvedProject } from "../../lib/types.js";

export interface Labels {
  /** The folder a project's labels are in. */
  dir(projectId: string): string;
  of(project: ResolvedProject, projectId: string, track: TrackName): TileLabel[] | null;
  /** One for each track whose labels stop well short of its audio: past there the layers just end. */
  notices(project: ResolvedProject, projectId: string): BannerNote[];
}

/** `pinned`: read every project's labels here (a fixture's), not in its own folder. */
export function labels(pinned?: string): Labels {
  const told = new Map<string, string | null>(); // track → the stamp of the file last logged
  const dir = (projectId: string): string => pinned ?? labelsDirFor(projectId);
  const of: Labels["of"] = (project, projectId, name) => {
    const at = dir(projectId);
    const tr = trackNamed(project, name);
    const found = tr ? trackLabelFile(project, tr.t, tr.meta, at) : null;
    const read = readLabelFile(found?.file ?? null);
    const key = path.join(at, `${labelSlug(name)}#${tr?.t.scene.id ?? "?"}`);
    const stamp = labelsFileStamp(found?.file ?? null);
    if (!told.has(key) || told.get(key) !== stamp) {
      console.log(
        `labels: ${told.has(key) ? "re-read" : "read"} ${found?.file ?? key} — ${read?.length ?? 0} tiles` +
          (found?.state === "stale" ? " (STALE: made from older words — `just descript label` refreshes it)" : "") +
          (read?.length ? ` (0–${read[read.length - 1].end.toFixed(1)}s)` : " (NO LABELING FILE — run `just descript label`)"),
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
        const cov = meta && labelCoverage(of(project, projectId, meta.name), t.mediaRef.audio?.duration);
        return meta && cov?.short ? [{ id: `labels:${labelSlug(meta.name)}`, message: `${meta.name}: ${cov.message} — ${RELABEL_HINT}` }] : [];
      }),
  };
}
