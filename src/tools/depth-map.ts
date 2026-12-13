// A photo card's depth map and the plate slices cut by it (docs/photo-cards.md, depth=map). The depth is measured
// on the clean plate (the person is a layer of its own), once, and kept by the plate's hash:
//
//   <cache>/analysis/<plate hash>.depth-<model>.png                 scripts/depth-map: grey, white near
//   <cache>/analysis/<depth hash>.slice-<i>of<n>.png                 slice i: the part at least that near, feathered
//
// The card draws the plate whole at the far depth, then each slice over it, nearer slices at nearer depths, so the
// near ground moves more than the far trees. Every slice is the plate again through a soft mask, and the plate is
// always under it, so a slice that moves apart from the one below shows plate, never a hole.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { imageHash, readGrey } from "./still-matte";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const DEPTH_MODEL = "depth-anything-v2-base";

/** Why the depth model cannot run here, or null. */
export function depthProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const hasUv = (env.PATH ?? "").split(path.delimiter).some((dir) => existsSync(path.join(dir, "uv")));
  return hasUv ? null : "uv is not installed (scripts/depth-map runs with it)";
}

/** The plate's depth map (white near), made once. Undefined, with a log line, when it cannot be made. */
export function ensureDepthMap(
  plate: string,
  o: { analysisDir: string; log?: (s: string) => void },
): string | undefined {
  const out = path.join(o.analysisDir, `${imageHash(plate)}.depth-${DEPTH_MODEL}.png`);
  if (existsSync(out)) return out;
  const problem = depthProblem();
  if (problem) {
    o.log?.(`Photo card: no depth map, so the plate is one plane: ${problem}`);
    return undefined;
  }
  o.log?.(`Photo card: depth map of ${path.basename(plate)} (Depth Anything V2 on the CPU, once)`);
  const r = spawnSync(path.join(STUDIO_ROOT, "scripts", "depth-map"), [plate, `${out}.tmp.png`], {
    encoding: "utf-8",
    timeout: 900_000,
  });
  if (r.status !== 0 || !existsSync(`${out}.tmp.png`)) {
    const why = r.stderr?.trim() ? r.stderr : (r.error?.message ?? "");
    o.log?.(`Photo card: no depth map, so the plate is one plane: ${why.trim().slice(-300)}`);
    return undefined;
  }
  renameSync(`${out}.tmp.png`, out);
  return out;
}

/** The slices: how many, the feather of each mask's edge (of the depth's range), and their size against the plate. */
export const SLICES = { count: 6, feather: 0.06, scale: 0.5, version: 1 };

export interface DepthSlice {
  file: string;
  /** the slice's nearness, 0 (the plate's far end) .. 1 (its near end): its threshold */
  near: number;
  size: [number, number];
}

/**
 * The plate cut into SLICES.count − 1 nested masks over the whole: slice i covers what is nearer than the i-th
 * quantile of the depth, with a soft edge, so each holds the same share of the picture.
 */
export function ensureDepthSlices(depth: string, analysisDir: string): DepthSlice[] {
  const g = readGrey(depth);
  const hist = new Array<number>(256).fill(0);
  for (const v of g.px) hist[v]++;
  const quantile = (q: number) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= q * g.px.length) return v / 255;
    }
    return 1;
  };
  const w = Math.max(16, Math.round(g.w * SLICES.scale));
  const h = Math.max(16, Math.round(g.h * SLICES.scale));
  const hash = imageHash(depth);
  const out: DepthSlice[] = [];
  for (let i = 1; i < SLICES.count; i++) {
    const t = quantile(i / SLICES.count);
    const file = path.join(analysisDir, `${hash}.slice-${i}of${SLICES.count}-v${SLICES.version}.png`);
    if (!existsSync(file)) {
      const lo = Math.round((t - SLICES.feather / 2) * 255);
      const span = Math.max(1, Math.round(SLICES.feather * 255));
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        depth,
        "-vf",
        `format=gray,scale=${w}:${h}:flags=area,lut=y='clip((val-${lo})*255/${span},0,255)',gblur=sigma=1.5`,
        "-frames:v",
        "1",
        `${file}.tmp.png`,
      ]);
      renameSync(`${file}.tmp.png`, file);
    }
    out.push({ file, near: t, size: [w, h] });
  }
  return out;
}
