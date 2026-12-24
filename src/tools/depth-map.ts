// A photo card's depth map and the plate slices cut by it (docs/photo-cards.md, depth=map). The depth is measured
// on the clean plate (the person is a layer of its own), once, and kept by the plate's hash:
//
//   <cache>/analysis/<plate hash>.depth-<model>.png                 grey, white near: Core ML's Small on Apple
//                                                                      silicon (src/tools/helpers/depth-video.swift --still),
//                                                                      else src/tools/helpers/depth-map's Base on the CPU
//   <cache>/analysis/<depth hash>.slice-<i>of<n>.png                 slice i: the part at least that near, feathered
//   <cache>/analysis/<depth>-<matte>-v<n>.near.png                   fg: what is nearer than the person (the photo's
//                                                                      own depth), and .person-only.png, the matte less it
//
// The card draws the plate whole at the far depth, then each slice over it, nearer slices at nearer depths, so the
// near ground moves more than the far trees. Every slice is the plate again through a soft mask, and the plate is
// always under it, so a slice that moves apart from the one below shows plate, never a hole.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeFileAtomic } from "../lib/atomic";
import { COREML_DEPTH, coremlDepthStill, depthBackend } from "./depth-video";
import { imageHash, readGrey } from "./still-matte";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The Python script's model (Base, on the CPU): Intel Macs and anything not Apple silicon. */
export const DEPTH_MODEL = "depth-anything-v2-base";

/** The model a depth map is made by here, which names its cache file: Core ML's Small on Apple silicon
 *  (src/tools/depth-video.ts depthBackend), else the script's Base. Never one for the other. */
export function depthModelFor(env: NodeJS.ProcessEnv = process.env, platform = process.platform, arch = process.arch) {
  return depthBackend(env, platform, arch) === "coreml" ? COREML_DEPTH.model : DEPTH_MODEL;
}

/** `<analysisDir>/<image hash>.depth-<model>.png` */
export const depthMapFile = (analysisDir: string, hash: string, model: string): string =>
  path.join(analysisDir, `${hash}.depth-${model}.png`);

/** Why the depth model cannot run here, or null. */
export function depthProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const hasUv = (env.PATH ?? "").split(path.delimiter).some((dir) => existsSync(path.join(dir, "uv")));
  return hasUv ? null : "uv is not installed (src/tools/helpers/depth-map runs with it)";
}

/**
 * The image's depth map (white near), made once. On Apple silicon by the Core ML model (a fraction of a second; it
 * falls back to the script, with a log line, when that fails), else by src/tools/helpers/depth-map. Undefined, with a log
 * line, when it cannot be made.
 */
export function ensureDepthMap(
  plate: string,
  o: { analysisDir: string; log?: (s: string) => void },
): string | undefined {
  const hash = imageHash(plate);
  if (depthBackend() === "coreml") {
    const out = depthMapFile(o.analysisDir, hash, COREML_DEPTH.model);
    if (existsSync(out)) return out;
    try {
      makeFileAtomic(out, (tmp) => {
        coremlDepthStill(plate, tmp, o.log);
      });
      return out;
    } catch (err) {
      o.log?.(`Photo card: Core ML depth failed, trying the script: ${(err as Error).message.trim().slice(-300)}`);
    }
  }
  const out = depthMapFile(o.analysisDir, hash, DEPTH_MODEL);
  if (existsSync(out)) return out;
  const problem = depthProblem();
  if (problem) {
    o.log?.(`Photo card: no depth map, so the plate is one plane: ${problem}`);
    return undefined;
  }
  o.log?.(`Photo card: depth map of ${path.basename(plate)} (Depth Anything V2 on the CPU, once)`);
  try {
    makeFileAtomic(out, (tmp) => {
      const r = spawnSync(path.join(STUDIO_ROOT, "src/tools/helpers", "depth-map"), [plate, tmp], {
        encoding: "utf-8",
        timeout: 900_000,
      });
      if (r.status !== 0 || !existsSync(tmp)) throw new Error(r.stderr?.trim() ? r.stderr : (r.error?.message ?? ""));
    });
    return out;
  } catch (err) {
    o.log?.(`Photo card: no depth map, so the plate is one plane: ${(err as Error).message.trim().slice(-300)}`);
    return undefined;
  }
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
      makeFileAtomic(file, (tmp) => {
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
          tmp,
        ]);
      });
    }
    out.push({ file, near: t, size: [w, h] });
  }
  return out;
}

/** The near layer: what is clearly nearer than the person, in the frame's lower and side bands (NEAR). */
export const NEAR = { margin: 0.06, anywhere: 0.15, below: 0.55, side: 0.2, scale: 0.25, minShare: 0.004, version: 2 };

export interface NearMatte {
  /** the near mask, grey at the image's size (white: nearer than the person) */
  file: string;
  /** the person's matte less the near mask, so nothing is drawn twice */
  personOnly: string;
  /** the share of the image the near mask covers */
  share: number;
}

/**
 * Cut the near layer from the photo's depth map (white near) and its person matte: pixels nearer than the main
 * person by NEAR.anywhere of the depth's range anywhere (branches over the lens), or by NEAR.margin in the lower
 * band (below NEAR.below of the height) or the side bands (NEAR.side of the width each side), and not part of the
 * main person (the matte's connected part under the
 * largest face, so the person's own hands, nearer than their face, stay with the person). Worked at a quarter of
 * the size, feathered, scaled back up. Undefined when it covers less than NEAR.minShare of the image.
 */
export function ensureNearMatte(
  depth: string,
  matte: string,
  face: [number, number, number, number] | undefined,
  analysisDir: string,
): NearMatte | undefined {
  const tag = `${imageHash(depth).slice(0, 8)}-${imageHash(matte).slice(0, 8)}-v${NEAR.version}`;
  const file = path.join(analysisDir, `${tag}.near.png`);
  const personOnly = path.join(analysisDir, `${tag}.person-only.png`);
  const meta = path.join(analysisDir, `${tag}.near.json`);
  if (existsSync(meta)) {
    const known = JSON.parse(readFileSync(meta, "utf-8")) as { share: number };
    return known.share >= NEAR.minShare && existsSync(file) ? { file, personOnly, share: known.share } : undefined;
  }
  const full = readGrey(matte);
  const w = Math.max(16, Math.round(full.w * NEAR.scale));
  const h = Math.max(16, Math.round(full.h * NEAR.scale));
  const small = (f: string) =>
    new Uint8Array(
      execFileSync(
        "ffmpeg",
        ["-v", "error", "-i", f, "-vf", `scale=${w}:${h}:flags=area,format=gray`, "-f", "rawvideo", "-"],
        {
          maxBuffer: w * h + 1024,
        },
      ),
    );
  const d = small(depth);
  const m = small(matte);
  // the main person: the matte's connected part under the largest face (else its largest part)
  const main = new Uint8Array(w * h);
  const seed = (() => {
    if (face) {
      const x = Math.round((face[0] + face[2] / 2) * (w / full.w));
      const y = Math.round((face[1] + face[3] / 2) * (h / full.h));
      if (m[y * w + x] > 127) return y * w + x;
    }
    let best = -1;
    for (let i = 0; i < w * h; i++) if (m[i] > 127 && (best < 0 || d[i] < d[best])) best = i;
    return best;
  })();
  const depths: number[] = [];
  if (seed >= 0) {
    const stack = [seed];
    main[seed] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      depths.push(d[i]);
      const x = i % w;
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (j < 0 || j >= w * h || main[j] || m[j] <= 127) continue;
        if ((j === i - 1 && x === 0) || (j === i + 1 && x === w - 1)) continue;
        main[j] = 1;
        stack.push(j);
      }
    }
  }
  depths.sort((a, b) => a - b);
  const personDepth = depths.length ? depths[Math.floor(depths.length / 2)] : 255;
  const cut = personDepth + NEAR.margin * 255;
  const far = personDepth + NEAR.anywhere * 255;
  const near = new Uint8Array(w * h);
  let count = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const band = y > NEAR.below * h || x < NEAR.side * w || x > (1 - NEAR.side) * w;
      if (!main[i] && (d[i] > far || (band && d[i] > cut))) {
        near[i] = 255;
        count++;
      }
    }
  const share = count / (w * h);
  writeFileSync(meta, JSON.stringify({ share, personDepth, cut }) + "\n");
  if (share < NEAR.minShare) return undefined;
  makeFileAtomic(file, (tmp) => {
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-s",
        `${w}x${h}`,
        "-i",
        "-",
        "-vf",
        `gblur=sigma=1.2,scale=${full.w}:${full.h}:flags=bicubic,format=gray`,
        "-frames:v",
        "1",
        tmp,
      ],
      { input: near },
    );
  });
  makeFileAtomic(personOnly, (tmp) => {
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      matte,
      "-i",
      file,
      "-filter_complex",
      "[0:v]format=gray[a];[1:v]format=gray[b];[a][b]blend=all_expr='A*(255-B)/255',format=gray",
      "-frames:v",
      "1",
      tmp,
    ]);
  });
  return { file, personOnly, share };
}
