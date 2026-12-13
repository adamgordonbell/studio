// A still image's person matte, for photo cards (docs/photo-cards.md): Apple Vision person segmentation at
// `.accurate` (one frame, about a second) and its face boxes, measured once and kept by the image's content hash:
//
//   scripts/person-matte-still.swift                          Vision, a grey PNG at the image's size + boxes
//   <cache>/analysis/<image hash>.person.still.png            the matte (luma = person coverage)
//   <cache>/analysis/<image hash>.person.still.json           StillMatte: sizes, person box, faces
//
//   <cache>/analysis/<image hash>.subject.still.*             subject=any: Vision's subject lift (any foreground)
//
// A mask the user gives (`matte=<file>` on the cue) replaces Vision's: its luma (or its alpha, when it has one) is
// the person. Its boxes are measured from it here, so nothing else changes.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MatteUnavailableError } from "./matte";
import { gpuGaveNoise, visionCompute } from "./matte-check";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SWIFT_SRC = path.join(STUDIO_ROOT, "scripts", "person-matte-still.swift");

/** What made it: a change to the model or the scaling is a new version, and a new matte. @2: the noise check
 *  (src/tools/matte-check.ts), so a matte a GPU made noise of is made again. */
export const STILL_ANALYSER = "apple-vision-person-still/accurate@2";

/** A still's matte, as the cache keeps it. Boxes are [x, y, w, h] in the image's pixels, y down. */
export interface StillMatte {
  analyser: string;
  /** the image's size; the matte PNG is the same size */
  size: [number, number];
  /** the box of pixels at least half covered, or null when no person was found */
  person: [number, number, number, number] | null;
  faces: [number, number, number, number][];
  /** the matte PNG's file name, beside this file */
  file: string;
  /** a user mask stood in for Vision's */
  user?: string;
}

/** The analyser, compiled once per version of its source into ~/.cache/studio/bin (as src/tools/matte.ts's). */
function stillMatteBinary(): string {
  if (process.platform !== "darwin") throw new MatteUnavailableError("it needs Apple Vision (macOS)");
  const src = readFileSync(SWIFT_SRC);
  const tag = crypto.createHash("sha256").update(src).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `person-matte-still-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("xcrun", ["swiftc", "-O", SWIFT_SRC, "-o", `${bin}.tmp`], { encoding: "utf-8" });
  if (r.status !== 0)
    throw new MatteUnavailableError(
      `swiftc failed: ${(r.stderr.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`,
    );
  renameSync(`${bin}.tmp`, bin);
  return bin;
}

/** The file's content hash, 16 hex digits: the matte's key (a renamed image keeps it). */
export function imageHash(file: string): string {
  return crypto.createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

/** ffmpeg pixel formats that carry alpha (pal8: a PNG palette, which may). */
const ALPHA_FORMATS = /^(rgba|bgra|argb|abgr|ya8|ya16|gbrap|yuva|rgba64|bgra64|pal8)/;

/** A grey image's pixels at its own size, through ffmpeg (alpha, when the file has one, else luma). */
export function readGrey(file: string): { w: number; h: number; px: Uint8Array } {
  const probe = execFileSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,pix_fmt", "-of", "json", file],
    { encoding: "utf-8" },
  );
  const s = (JSON.parse(probe) as { streams: { width: number; height: number; pix_fmt: string }[] }).streams[0];
  const alpha = ALPHA_FORMATS.test(s.pix_fmt);
  const vf = alpha ? "format=rgba,alphaextract,format=gray" : "format=gray";
  const px = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", vf, "-f", "rawvideo", "-"], {
    maxBuffer: s.width * s.height * 2 + 1024,
  });
  return { w: s.width, h: s.height, px: new Uint8Array(px.buffer, px.byteOffset, px.length) };
}

/** The box of pixels at least half covered, or null. */
export function personBox(m: { w: number; h: number; px: Uint8Array }): [number, number, number, number] | null {
  let x0 = m.w;
  let y0 = m.h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < m.h; y++)
    for (let x = 0; x < m.w; x++)
      if (m.px[y * m.w + x] >= 128) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 >= x0 ? [x0, y0, x1 - x0 + 1, y1 - y0 + 1] : null;
}

/**
 * The still's matte, made once (Vision, or the user's mask) and cached by the image's hash. Returns the JSON file's
 * path; the PNG is beside it.
 */
export function ensureStillMatte(
  image: string,
  o: { analysisDir: string; userMask?: string; subject?: "any"; log?: (s: string) => void },
): string {
  const hash = imageHash(image);
  const tag = o.userMask ? `user-${imageHash(o.userMask)}` : "still";
  const kind = o.subject === "any" && !o.userMask ? "subject" : "person";
  const json = path.join(o.analysisDir, `${hash}.${kind}.${tag}.json`);
  const png = path.join(o.analysisDir, `${hash}.${kind}.${tag}.png`);
  if (existsSync(json) && existsSync(png)) {
    try {
      const known = JSON.parse(readFileSync(json, "utf-8")) as StillMatte;
      if (known.analyser === STILL_ANALYSER) return json;
    } catch {
      // made again below
    }
  }
  mkdirSync(o.analysisDir, { recursive: true });
  let made: StillMatte;
  if (o.userMask) {
    // the user's mask, as grey at the image's size (scaled when it is not)
    const size = readGrey(image);
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      o.userMask,
      "-vf",
      `format=rgba,${hasAlpha(o.userMask) ? "alphaextract" : "format=gray"},scale=${size.w}:${size.h}:flags=bicubic,format=gray`,
      "-frames:v",
      "1",
      png,
    ]);
    const m = readGrey(png);
    made = {
      analyser: STILL_ANALYSER,
      size: [m.w, m.h],
      person: personBox(m),
      faces: [],
      file: path.basename(png),
      user: path.basename(o.userMask),
    };
  } else {
    o.log?.(`Photo card: ${kind} matte of ${path.basename(image)} (Apple Vision)`);
    const out = execFileSync(
      stillMatteBinary(),
      [
        image,
        "--out",
        `${png}.tmp.png`,
        "--compute",
        visionCompute(),
        ...(kind === "subject" ? ["--subject", "any"] : []),
      ],
      { encoding: "utf-8" },
    );
    renameSync(`${png}.tmp.png`, png);
    const r = JSON.parse(out.trim().split("\n").pop() ?? "{}") as {
      size: [number, number];
      person: [number, number, number, number] | null;
      faces: [number, number, number, number][];
      device?: string;
      fallback?: boolean;
      noisy?: boolean;
    };
    if (r.fallback) gpuGaveNoise(`Photo card: ${kind} matte of ${path.basename(image)}`, r.device ?? "cpu", o.log);
    if (r.noisy)
      (o.log ?? console.warn)(
        `⚠ Photo card: the ${kind} matte of ${path.basename(image)} looks like noise even on ${r.device}`,
      );
    made = { analyser: STILL_ANALYSER, size: r.size, person: r.person, faces: r.faces, file: path.basename(png) };
  }
  writeFileSync(json, JSON.stringify(made, null, 1) + "\n");
  return json;
}

function hasAlpha(file: string): boolean {
  const fmt = execFileSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "csv=p=0", file],
    { encoding: "utf-8" },
  ).trim();
  return ALPHA_FORMATS.test(fmt);
}
