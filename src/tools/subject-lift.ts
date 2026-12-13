// An image collage's look=cutout (docs/image-collage.md): each image's subject lifted out of its background with
// Apple Vision's subject lift, made once and kept by the image's content hash:
//
//   scripts/subject-lift.swift                  Vision, an RGBA PNG cut to the subject's box
//   <analysis>/<image hash>.lift.png            the cut-out (straight alpha, Vision's soft edge)
//   <analysis>/<image hash>.lift.json           its box in the image, or box null: Vision found no subject; and
//                                               the edges of the photo that cut the subject off (a runner cropped
//                                               at the waist: "bottom"), which never stands on a surface
//
// It runs after planning, on the composition: the plan times each image by its own file name, and the cut-out
// takes its place only in what is drawn.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Composition } from "../types/composition";
import { gpuGaveNoise, visionCompute } from "./matte-check";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "subject-lift.swift");

/** What made it: a change to the model or the cut is a new version, and a new cut-out. @5: the noise check
 *  (src/tools/matte-check.ts), so a cut-out a GPU made noise of is made again. */
export const LIFT_ANALYSER = "apple-vision-subject-lift/largest@5";

export class LiftUnavailableError extends Error {}

interface LiftRecord {
  analyser: string;
  box: [number, number, number, number] | null;
  cut?: string[];
  foot?: number;
}

/** A cut-out: its PNG, the edges of the photo that cut its subject off, and where the subject ends (a share of the
 *  PNG's height: a margin is left under it). */
export interface Lift {
  png: string;
  cut: string[];
  foot: number;
}

/** The analyser, compiled once per version of its source into ~/.cache/studio/bin (as src/tools/matte.ts's). */
function liftBinary(): string {
  if (process.platform !== "darwin") throw new LiftUnavailableError("it needs Apple Vision (macOS 14)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `subject-lift-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new LiftUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

/** The cut-out of `image` (an absolute path), made once, or undefined when there is no subject. */
export function ensureLift(image: string, analysisDir: string, log?: (s: string) => void): Lift | undefined {
  const hash = crypto.createHash("sha256").update(readFileSync(image)).digest("hex").slice(0, 16);
  const png = path.join(analysisDir, `${hash}.lift.png`);
  const json = path.join(analysisDir, `${hash}.lift.json`);
  try {
    const known = JSON.parse(readFileSync(json, "utf-8")) as LiftRecord;
    if (known.analyser === LIFT_ANALYSER)
      return known.box && existsSync(png) ? { png, cut: known.cut ?? [], foot: known.foot ?? 1 } : undefined;
  } catch {
    // made below
  }
  mkdirSync(analysisDir, { recursive: true });
  const r = spawnSync(liftBinary(), [image, "--out", png, "--compute", visionCompute()], { encoding: "utf-8" });
  if (r.status !== 0) throw new LiftUnavailableError((r.stderr || "Vision failed").trim().slice(0, 400));
  const got = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as {
    box: LiftRecord["box"];
    cut?: string[];
    foot?: number;
    seconds?: number;
    device?: string;
    fallback?: boolean;
    noisy?: boolean;
  };
  if (got.fallback) gpuGaveNoise(`Cut-out of ${path.basename(image)}`, got.device ?? "cpu", log);
  if (got.noisy) (log ?? console.warn)(`⚠ Cut-out of ${path.basename(image)}: looks like noise even on ${got.device}`);
  writeFileSync(
    json,
    JSON.stringify({
      analyser: LIFT_ANALYSER,
      box: got.box,
      cut: got.cut ?? [],
      foot: got.foot ?? 1,
    } satisfies LiftRecord),
  );
  log?.(
    `Cut-out: ${path.basename(image)} ${got.box ? "lifted" : "has no subject Vision can lift"} (${got.seconds ?? "?"} s)`,
  );
  return got.box ? { png, cut: got.cut ?? [], foot: got.foot ?? 1 } : undefined;
}

/**
 * Every look=cutout collage's images, drawn as their cut-outs: props.images[].src becomes the cut-out's path
 * (relative to the project, as `publicPath` makes it), props.images[].cut the edges the photo cut it off at, and
 * props.images[].foot where its subject ends (a share of the cut-out's height). An image with no subject, or a machine without Vision, keeps
 * its picture, said once.
 */
export function applyCutouts(
  composition: Composition,
  o: { projectDir: string; analysisDir: string; publicPath: (abs: string) => string; log?: (s: string) => void },
): Composition {
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      if (entry.component !== "collage") continue;
      const p = entry.props as { look?: string; images?: { src: string; cut?: string[]; foot?: number }[] };
      if (p.look !== "cutout" || !p.images) continue;
      for (const im of p.images) {
        const abs = path.resolve(o.projectDir, im.src);
        if (!existsSync(abs)) continue;
        try {
          const lift = ensureLift(abs, o.analysisDir, o.log);
          if (lift) {
            im.src = o.publicPath(lift.png);
            if (lift.cut.length) im.cut = lift.cut;
            if (lift.foot < 1) im.foot = lift.foot;
          }
        } catch (err) {
          if (!(err instanceof LiftUnavailableError)) throw err;
          o.log?.(`Cut-out: ${path.basename(abs)} is drawn whole: ${err.message}`);
        }
      }
    }
  return composition;
}
