/**
 * download-tracks.ts — Download video files for Descript sequence tracks.
 *
 * Given a resolved sequence and a track filter, downloads each track's
 * original video via the Descript artifacts API. Uses the global cache
 * (~/.cache/studio/descript/, or STUDIO_DESCRIPT_CACHE) so repeated downloads are instant.
 *
 * JWT is refreshed before each download to handle long-running operations
 * where the 5-minute token may expire between files.
 */

import fs from "node:fs";
import path from "node:path";
import { downloadMediaArtifact, ensureFreshJwt } from "./descript-api.js";
import { assetGuidOf, type SourceTrack } from "./composition-source.js";
import { DESCRIPT_CACHE_DIR } from "./audio-cache-dir.js";

/** Map of descript track name → desired local filename */
export type TrackFilter = Map<string, string>;

export interface DownloadedTrack {
  /** Descript track name (scene.name) */
  descriptName: string;
  /** Local filename (user-chosen motion name + .mp4) */
  localFile: string;
  /** Absolute path to the downloaded file in the output directory */
  localPath: string;
  /** Asset GUID from the Descript mediaRef */
  assetGuid: string;
}

/**
 * Download filtered tracks of what a composition was cut from (a sequence's tracks, or one recording).
 *
 * For each track matching the filter:
 * 1. Check the global cache (~/.cache/studio/descript/{assetGuid}.video)
 * 2. If not cached, download via downloadMediaArtifact (which caches internally)
 * 3. Copy from cache to the output directory with the user-friendly filename
 *
 * Returns metadata about each downloaded track.
 */
export async function downloadTracks(opts: {
  jwt: string;
  projectId: string;
  /** what the composition was cut from (compositionSource): sequence tracks, or one recording */
  tracks: SourceTrack[];
  trackFilter: TrackFilter;
  outDir: string;
  /** where a file goes when the project already says (script.md's VIDEO path), by local file name; else outDir */
  destFor?: Map<string, string>;
}): Promise<{ jwt: string; tracks: DownloadedTrack[] }> {
  let { jwt } = opts;
  const { projectId, tracks, trackFilter, outDir } = opts;
  const downloaded: DownloadedTrack[] = [];

  fs.mkdirSync(outDir, { recursive: true });

  // Global cache directory for Descript video downloads
  const cacheDir = DESCRIPT_CACHE_DIR;
  fs.mkdirSync(cacheDir, { recursive: true });

  for (const track of tracks) {
    const sceneName = track.name;
    const localFile = trackFilter.get(sceneName);
    if (!localFile) continue;

    const assetGuid = assetGuidOf(track.mediaRef);

    if (!assetGuid) {
      console.log(`   WARNING: Track "${sceneName}" has no assetGuid, skipping`);
      continue;
    }

    const localPath = opts.destFor?.get(localFile) ?? path.join(outDir, localFile);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });

    // Skip if already present in the output directory
    if (fs.existsSync(localPath)) {
      console.log(`   ${localFile} — already exists, skipping download`);
      downloaded.push({ descriptName: sceneName, localFile, localPath, assetGuid });
      continue;
    }

    // Refresh JWT before each download (videos can be multi-GB)
    jwt = ensureFreshJwt(jwt);

    console.log(`   ${localFile} — downloading (asset ${assetGuid.substring(0, 8)}...)...`);

    // downloadMediaArtifact handles its own caching in the cacheDir
    const cachedPath = await downloadMediaArtifact(jwt, projectId, assetGuid, {
      type: "video",
      cacheDir,
    });

    // Copy from cache to output directory
    // a clone where the disk can (APFS): the project's copy and the cache's share their bytes until one changes
    fs.copyFileSync(cachedPath, localPath, fs.constants.COPYFILE_FICLONE);
    console.log(`   ${localFile} — done`);

    downloaded.push({ descriptName: sceneName, localFile, localPath, assetGuid });
  }

  // Check for unmatched filter entries
  const matchedNames = new Set(downloaded.map((d) => d.descriptName));
  for (const [descriptName] of trackFilter) {
    if (!matchedNames.has(descriptName)) {
      const available = tracks.map((t) => `"${t.name}"`).join(", ");
      throw new Error(`Track "${descriptName}" not found. Available: ${available}`);
    }
  }

  return { jwt, tracks: downloaded };
}

/**
 * Parse the --tracks CLI flag into a TrackFilter map.
 *
 * Format: "descript-filename:motion-name,descript-filename:motion-name,..."
 * Example: "wide-no-head.mp4:main,wide-head-only.mp4:head"
 *
 * Returns a Map from Descript track name → "motion-name.mp4"
 */
export function parseTrackFilter(tracksArg: string): TrackFilter {
  const filter: TrackFilter = new Map();
  for (const pair of tracksArg.split(",")) {
    const sep = pair.lastIndexOf(":");
    if (sep < 0) {
      throw new Error(`Invalid --tracks entry "${pair}": expected "descript-name:motion-name"`);
    }
    const descriptName = pair.substring(0, sep).trim();
    const motionName = pair.substring(sep + 1).trim();
    if (!descriptName || !motionName) {
      throw new Error(`Invalid --tracks entry "${pair}": both names must be non-empty`);
    }
    // Ensure motion name ends with .mp4
    const localFile = motionName.endsWith(".mp4") ? motionName : `${motionName}.mp4`;
    filter.set(descriptName, localFile);
  }
  return filter;
}
