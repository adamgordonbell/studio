// `motion activity <file.mp4>`: where a video's picture stays empty, or is busy, on any video file.
//
//   src/tools/helpers/activity.py   the measurement (every frame, per cell: change, peak change, detail) and the scan
//   this file             caches the measurement by the picture's hash, so a second query on the same render is a
//                         second long; the cache gc (commands/cache.ts, at the end of every render and on
//                         studio cache gc) drops measurements no one has asked for in CACHE_DAYS
//
// The measurement lives in ~/.cache/studio/activity/<picture hash>-v<schema>.npz. Re-encoding the audio keeps the
// hash (pictureHash), any change to the picture makes a new one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";
import { callerPath } from "../commands/common";
import { venvPythonOrExit } from "../lib/python";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(STUDIO_ROOT, "src/tools/helpers/activity.py");
const SCHEMA = 3; // bump with src/tools/helpers/activity.py's stored arrays, so old measurements are not read
export const CACHE_DAYS = 14;
/** A sheet is for looking at once: kept a day, like stills and clips. */
const SHEET_DAYS = 1;

const USAGE = `motion activity <file.mp4> [--busy|--captions|--pace [short|fast|slow]|--heatmap] [-n N] [--shorts] [--sheet [out.jpg]] [--json [--raw]]
  default: where the frame stays empty, ranked by area x time
  --busy: the 4 s stretches where most of the frame changes
  --captions: finds the caption band (a thin row band that changes most, through most of the video) and reports when
  the area around it is busy too: captions over moving content; says so when there is no band
  --pace: the waits between beats (something new appearing) longer than good videos of the kind allow; short
  (vertical, under 3 min: the default for those), fast (long-form talking head; the default otherwise) or slow
  (diagram explainers). The standards and where they come from: src/tools/helpers/activity.py, PACE
  --shorts: empty space under the short apps' interface (bottom, right-hand buttons, top tabs) counts for less, so
  open room ranks first; sheets outline those zones. Where the zones come from: src/tools/helpers/activity.py, UI_ZONES
  --heatmap: no ranking; the share of the video each part of the frame is empty, and the regions empty half or more
  --json: findings with their worst regions (throughout = 95%+ of the span, mostly = 80%+); --raw adds per-cell grids
  --sheet alone writes to the cache (~/.cache/studio/activity-sheets, kept a day) and prints the path`;

export function cacheDir(bucket = "activity"): string {
  const dir = path.join(os.homedir(), ".cache", "studio", bucket);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Files in a bucket untouched for `keep` days, or `days` if longer. */
function stale(bucket: string, keep: number, days: number): string[] {
  const cutoff = Date.now() - Math.max(keep, days) * 86_400_000;
  const dir = cacheDir(bucket);
  return readdirSync(dir)
    .map((n) => path.join(dir, n))
    .filter((p) => statSync(p).mtimeMs < cutoff);
}

/** For the cache gc: measurements no one has queried in CACHE_DAYS (each use touches its file). */
export const staleMeasurements = (days = 0): string[] => stale("activity", CACHE_DAYS, days);
/** For the cache gc: sheets written to the cache over a day ago (one named with --sheet <file> is the user's). */
export const staleSheets = (days = 0): string[] => stale("activity-sheets", SHEET_DAYS, days);

/** The measurement for a video: from the cache, or made now (30-60 s for a short, at about one core). */
export function measure(video: string): string {
  const dir = cacheDir();
  const npz = path.join(dir, `${pictureHash(video)}-v${SCHEMA}.npz`);
  if (existsSync(npz)) {
    const now = new Date();
    utimesSync(npz, now, now);
  } else {
    console.error(`→ measuring ${path.basename(video)} (once per picture; about half its length for a 1080p short)...`);
    const tmp = `${npz}.tmp-${process.pid}.npz`;
    execFileSync(venvPythonOrExit(STUDIO_ROOT), [SCRIPT, "extract", video, tmp], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    execFileSync("mv", [tmp, npz]);
  }
  return npz;
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

export function cmdActivity(args: string[]): void {
  const pos: string[] = [];
  const pass: string[] = [];
  let toward = "empty";
  let heatmap = false;
  let sheet: string | undefined; // "": into the cache
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--empty" || a === "--busy" || a === "--captions") toward = a.slice(2);
    else if (a === "--pace") {
      toward = "pace";
      if (["short", "fast", "slow"].includes(args[i + 1])) pass.push("--profile", args[++i]);
    } else if (a === "--heatmap") heatmap = true;
    else if (a === "-n") pass.push(a, args[++i]);
    else if (a === "--sheet") {
      const named = args[i + 1] !== undefined && /\.(jpe?g|png)$/i.test(args[i + 1]);
      sheet = named ? callerPath(args[++i]) : "";
    } else if (a === "--json" || a === "--raw" || a === "--shorts") pass.push(a);
    else if (a.startsWith("-")) fail(`activity: ${a}?\n${USAGE}`);
    else pos.push(a);
  }
  if (pos.length !== 1) fail(USAGE);
  const video = callerPath(pos[0]);
  if (!existsSync(video)) fail(`activity: no file ${video}`);
  const npz = measure(video);
  if (sheet === "") {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    sheet = path.join(
      cacheDir("activity-sheets"),
      `${path.basename(video, path.extname(video))}-${heatmap ? "heatmap" : toward}-${stamp}.jpg`,
    );
  }
  if (sheet !== undefined) pass.push("--sheet", sheet);
  const query = heatmap ? ["heatmap", npz] : ["scan", npz, "--toward", toward];
  execFileSync(venvPythonOrExit(STUDIO_ROOT), [SCRIPT, ...query, "--video", video, ...pass], { stdio: "inherit" });
  if (sheet !== undefined && existsSync(sheet)) console.error(`→ sheet: ${sheet}`);
}
