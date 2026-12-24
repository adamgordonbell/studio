// A photo card's background plate (docs/photo-cards.md): the photo with its person taken out, so the person can
// move at its own depth over it without leaving a copy of itself behind. Made once per image and kept by the
// image's content hash (and the matte's, for the fallback):
//
//   <cache>/analysis/<image hash>.plate.png              Gemini's (src/tools/helpers/clean-plate), at the photo's size
//   <cache>/analysis/<image hash>.plate-blur-<m>.png     without Gemini: the photo blurred where the matte is
//   <cache>/analysis/<plate hash>.plate-nonear-<n>.png   the plate without the near layer's objects (nearPlate)
//
// A plate the user gives (`plate=<file>` on the cue) is used as it is. The fallback hides the person in a smear
// of the colours around them, which reads as background once the card's depth of field softens it.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeFileAtomic } from "../lib/atomic";
import { imageHash } from "./still-matte";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export interface Plate {
  file: string;
  /** how it was made: "user", "gemini" or "blur" */
  how: "user" | "gemini" | "blur";
}

/** Why Gemini cannot make a plate here, or null. */
export function plateProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.GEMINI_API_KEY) return "GEMINI_API_KEY is not set (.env.example)";
  const hasUv = (env.PATH ?? "").split(path.delimiter).some((dir) => existsSync(path.join(dir, "uv")));
  return hasUv ? null : "uv is not installed (src/tools/helpers/clean-plate runs with it)";
}

/** Run src/tools/helpers/clean-plate, which writes `made`; throws with its reason when it does not. */
function cleanPlate(args: string[], made: string): void {
  const r = spawnSync(path.join(STUDIO_ROOT, "src/tools/helpers", "clean-plate"), args, {
    encoding: "utf-8",
    timeout: 180_000,
  });
  if (r.status !== 0 || !existsSync(made)) throw new Error(r.stderr?.trim() ? r.stderr : (r.error?.message ?? ""));
}

export function ensurePlate(
  image: string,
  o: { analysisDir: string; matte: string; userPlate?: string; log?: (s: string) => void },
): Plate {
  if (o.userPlate) return { file: o.userPlate, how: "user" };
  const hash = imageHash(image);
  const made = path.join(o.analysisDir, `${hash}.plate.png`);
  if (existsSync(made)) return { file: made, how: "gemini" };
  const problem = plateProblem();
  if (!problem) {
    o.log?.(`Photo card: a clean plate for ${path.basename(image)} (Gemini, about 15 s, once)`);
    try {
      makeFileAtomic(made, (tmp) => {
        cleanPlate([image, tmp], tmp);
      });
      return { file: made, how: "gemini" };
    } catch (err) {
      o.log?.(`Photo card: no clean plate from Gemini (${(err as Error).message.trim().slice(-300)})`);
    }
  } else o.log?.(`Photo card: no clean plate for ${path.basename(image)}, so a blurred one: ${problem}`);
  return { file: blurPlate(image, o.matte, o.analysisDir, hash), how: "blur" };
}

/**
 * The plate with the near layer's objects taken out as well (leaves in front of the person), for a card that draws
 * the near layer: it moves ahead of the plate, and would otherwise leave their copy showing at its edge. Gemini
 * fills what the near mask covers; its answer is merged over the plate only there (the mask grown and feathered),
 * so the rest of the plate is unchanged. Without Gemini, or if it fails, the stretch fill of blurPlate.
 */
export function nearPlate(plate: string, near: string, o: { analysisDir: string; log?: (s: string) => void }): string {
  const hash = imageHash(plate);
  const out = path.join(o.analysisDir, `${hash}.plate-nonear-${imageHash(near).slice(0, 8)}.png`);
  if (existsSync(out)) return out;
  const problem = plateProblem();
  if (!problem) {
    o.log?.(`Photo card: the plate without the near objects (Gemini, about 15 s, once)`);
    try {
      makeFileAtomic(out, (tmp) => {
        const gem = `${tmp}.gemini.png`;
        try {
          cleanPlate([plate, gem, "--mask", near], gem);
          mergeThrough(plate, gem, near, tmp);
        } finally {
          rmSync(gem, { force: true });
        }
      });
      return out;
    } catch (err) {
      o.log?.(
        `Photo card: no near-free plate from Gemini (${(err as Error).message.trim().slice(-300)}), so a stretch fill`,
      );
    }
  }
  return blurPlate(plate, near, o.analysisDir, hash);
}

/** `fill` over `base` where `mask` is (grown a little and feathered), at base's size, into `out`. */
function mergeThrough(base: string, fill: string, mask: string, out: string): void {
  const [iw, ih] = sizeOf(base);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    base,
    "-i",
    fill,
    "-i",
    mask,
    "-filter_complex",
    // maskedmerge works plane by plane, so all three in planar RGB at the base's size
    `[0:v]format=gbrp[a];[1:v]scale=${iw}:${ih}:flags=bicubic,format=gbrp[f];` +
      `[2:v]format=gray,scale=${iw}:${ih},lut=y='if(gt(val,12),255,0)',dilation,dilation,dilation,gblur=sigma=${Math.round(iw / 300)},lut=y='min(255,val*3)',format=gbrp[m];` +
      "[a][f][m]maskedmerge,format=rgb24",
    "-frames:v",
    "1",
    out,
  ]);
}

function sizeOf(image: string): [number, number] {
  const [w, h] = execFileSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", image],
    { encoding: "utf-8" },
  )
    .trim()
    .split(",")
    .map(Number);
  return [w, h];
}

/**
 * Without Gemini: the person filled in from the colours around them (rowFill), at an eighth of the size, then
 * blurred, scaled up and merged over the photo through the matte (grown and feathered). A soft smear of the background
 * where the person was, with none of the person's own colour in it.
 */
export function blurPlate(image: string, matte: string, dir: string, hash: string): string {
  const out = path.join(dir, `${hash}.plate-blur-${imageHash(matte).slice(0, 8)}.png`);
  if (existsSync(out)) return out;
  const [iw, ih] = sizeOf(image);
  const w = Math.max(8, Math.round(iw / 8));
  const h = Math.max(8, Math.round(ih / 8));
  const raw = (file: string, fmt: string, extra = "") =>
    execFileSync(
      "ffmpeg",
      ["-v", "error", "-i", file, "-vf", `scale=${w}:${h}:flags=area${extra},format=${fmt}`, "-f", "rawvideo", "-"],
      {
        maxBuffer: w * h * 4 + 1024,
      },
    );
  const rgb = raw(image, "rgb24");
  // the matte grown a little (a 3×3 max at this size: 24 px of the photo), so no edge of the person is kept
  const m = raw(matte, "gray", ",format=gray,dilation,dilation");
  const fill = rowFill(rgb, m, w, h);
  makeFileAtomic(out, (tmp) => {
    const tmpSmall = `${tmp}.small.png`;
    try {
      execFileSync(
        "ffmpeg",
        ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-i", "-", tmpSmall],
        {
          input: fill,
        },
      );
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        image,
        "-i",
        tmpSmall,
        "-i",
        matte,
        "-filter_complex",
        // maskedmerge works plane by plane, so all three in planar RGB at the photo's size
        `[0:v]format=gbrp[a];[1:v]gblur=sigma=2,scale=${iw}:${ih}:flags=bicubic,format=gbrp[f];` +
          `[2:v]format=gray,scale=${iw}:${ih},lut=y='if(gt(val,12),255,0)',dilation,dilation,dilation,dilation,gblur=sigma=${Math.round(iw / 120)},lut=y='min(255,val*8)',format=gbrp[m];` +
          "[a][f][m]maskedmerge,format=rgb24",
        "-frames:v",
        "1",
        tmp,
      ]);
    } finally {
      rmSync(tmpSmall, { force: true });
    }
  });
  return out;
}

/**
 * Fill the pixels the mask covers from the ones it does not: along each row, a masked run takes a ramp between the
 * nearest unmasked pixels on its left and right (or the one side it has), then each column is smoothed through the
 * filled runs, so the rows' streaks blend. A stretch of the background across where the person stood.
 */
export function rowFill(rgb: Uint8Array, mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h * 3; i++) out[i] = rgb[i];
  const hole = (i: number) => mask[i] > 20;
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!hole(y * w + x)) {
        x++;
        continue;
      }
      let e = x;
      while (e < w && hole(y * w + e)) e++;
      // the colours a little way out from the run, past the matte's soft edge
      const l = x > 2 ? (y * w + x - 3) * 3 : -1;
      const r = e < w - 2 ? (y * w + e + 2) * 3 : -1;
      for (let k = x; k < e; k++) {
        const u = (k - x + 1) / (e - x + 1);
        for (let c = 0; c < 3; c++) {
          const lv = l >= 0 ? rgb[l + c] : rgb[r + c];
          const rv = r >= 0 ? rgb[r + c] : lv;
          out[(y * w + k) * 3 + c] = l < 0 && r < 0 ? 128 : lv + (rv - lv) * u;
        }
      }
      x = e;
    }
  }
  // the columns: a running box down each one, only inside the holes
  const rad = Math.max(2, Math.round(h / 30));
  const res = Float32Array.from(out);
  for (let x = 0; x < w; x++)
    for (let y = 0; y < h; y++) {
      if (!hole(y * w + x)) continue;
      const sum = [0, 0, 0];
      let n = 0;
      for (let j = Math.max(0, y - rad); j <= Math.min(h - 1, y + rad); j++) {
        for (let c = 0; c < 3; c++) sum[c] += out[(j * w + x) * 3 + c];
        n++;
      }
      for (let c = 0; c < 3; c++) res[(y * w + x) * 3 + c] = sum[c] / n;
    }
  const bytes = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h * 3; i++) bytes[i] = Math.max(0, Math.min(255, Math.round(res[i])));
  return bytes;
}
