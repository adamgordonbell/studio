// Where a look=cutout collage's cut-outs can rest (docs/image-collage.md § Cut-outs): the shelf edges, desk edges
// and sills in a recording's room, and the side the room's light comes from. Found once per recording by
// src/tools/helpers/collage-surfaces.py (OpenCV lines, Depth Anything to confirm a level edge with one depth over it) and kept
// by the picture's hash:
//
//   ~/.cache/studio/collage-surfaces/<picture hash>.json
//
// Positions are shares of the recording's width and height, so the proxy and the recording give the same answer.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pictureHash } from "../lib/cache";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(STUDIO_ROOT, "src/tools/helpers", "collage-surfaces.py");
export const SURFACES_VERSION = "collage-surfaces@6";

/** A level edge something could stand on: its row and its run, shares of the recording. */
export interface RoomSurface {
  y: number;
  x0: number;
  x1: number;
  /** 0–1: how sure (edge strength, length, one depth over it) */
  score: number;
  /** the height up to the next surface over it (the shelf above), or null */
  gap: number | null;
}

export interface RoomSurfaces {
  version: string;
  surfaces: RoomSurface[];
  /** where a cast shadow falls: a unit vector, away from the light */
  light: { dx: number; dy: number };
  /** how out of focus the room is beside the person: 0 as sharp as the person, 1 far softer */
  soft?: number;
}

const said = new Set<string>();

/** The surfaces of the recording `file` (absolute), `durationS` long; undefined when they cannot be found. */
export function roomSurfaces(file: string, durationS: number, log?: (s: string) => void): RoomSurfaces | undefined {
  let hash: string;
  try {
    hash = pictureHash(file);
  } catch {
    return undefined;
  }
  const dir = path.join(os.homedir(), ".cache", "studio", "collage-surfaces");
  const json = path.join(dir, `${hash}.json`);
  try {
    const known = JSON.parse(fs.readFileSync(json, "utf-8")) as RoomSurfaces;
    if (known.version === SURFACES_VERSION) return known;
  } catch {
    // found below
  }
  fs.mkdirSync(dir, { recursive: true });
  // six frames spread over the recording: their median is the room with the person's moves smoothed out
  const d = Math.max(0.5, durationS);
  const times = [0.08, 0.25, 0.42, 0.58, 0.75, 0.92].map((f) => Math.round(f * d * 1000)).join(",");
  const tmp = `${json}.tmp.${process.pid}`;
  const r = spawnSync(SCRIPT, ["--video", file, "--times", times, "--json", tmp], {
    encoding: "utf-8",
    timeout: 15 * 60 * 1000,
  });
  if (r.status !== 0 || !fs.existsSync(tmp)) {
    const err = r.stderr?.trim() ? r.stderr : (r.error?.message ?? "failed");
    const why = err.trim().split("\n").pop() ?? "failed";
    if (!said.has(file)) {
      said.add(file);
      (log ?? console.error)(
        `Collage surfaces: none for ${path.basename(file)} (${why.slice(0, 200)}); cut-outs float`,
      );
    }
    return undefined;
  }
  fs.renameSync(tmp, json);
  const got = JSON.parse(fs.readFileSync(json, "utf-8")) as RoomSurfaces;
  (log ?? console.error)(`Collage surfaces: ${got.surfaces.length} in ${path.basename(file)}`);
  return got;
}
