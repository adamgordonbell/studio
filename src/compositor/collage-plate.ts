// What an image collage's grade=match (./collage.ts) matches to: the scene's brightness where each image will sit,
// and each image's own. Measured before the draw list is written (src/render/native.ts, src/render/preview-list.ts),
// Node only (ffmpeg), and stamped on the entry:
//
//   props.plate        the camera's picture at the block's first frame (the frame the layout is made in), on a
//                      grid of PLATE.cell layout px: luma 0–255 per cell
//   props.imageLuma    per image src: [mean, standard deviation] of its luma, 0–1 (alpha-weighted for a cut-out)
//   props.surfaces     look=cutout: the room's level edges a cut-out can rest on (src/tools/collage-surfaces.ts),
//                      in layout px through the same picture; props.light, where a cast shadow falls; and
//                      props.soft, how out of focus the room is
//
// Reads are cached by file, time and crop in ~/.cache/studio/collage-plate.json (a seek into a recording costs a
// second).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Composition } from "../types/composition";
import { type EvalContext, FPS, picturesAtFrame } from "./evaluate";
import { collageRefFrame, type LayoutSurface } from "./collage-layout";
import { roomSurfaces } from "../tools/collage-surfaces";

export const PLATE = { cell: 40 };

export interface PlateGrid {
  w: number;
  h: number;
  cell: number;
  /** base64, a byte of luma per cell, row by row */
  luma: string;
}

const CACHE = path.join(os.homedir(), ".cache", "studio", "collage-plate.json");
let cache: Record<string, string> | undefined;
function cached(key: string, make: () => Buffer): Buffer {
  if (!cache) {
    try {
      cache = JSON.parse(fs.readFileSync(CACHE, "utf8")) as Record<string, string>;
    } catch {
      cache = {};
    }
  }
  if (cache[key]) return Buffer.from(cache[key], "base64");
  const got = make();
  cache[key] = got.toString("base64");
  return got;
}
function save(): void {
  if (!cache) return;
  try {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    fs.writeFileSync(CACHE, JSON.stringify(cache));
  } catch {
    // read again next time
  }
}

const ffmpeg = (args: string[]) =>
  execFileSync("ffmpeg", ["-v", "error", ...args, "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });

/** An image's luma mean and spread, 0–1, weighted by its alpha. */
function imageLuma(file: string): [number, number] {
  const st = fs.statSync(file);
  const px = cached(`img:${file}:${st.mtimeMs}:${st.size}`, () =>
    ffmpeg(["-i", file, "-vf", "scale=64:64:flags=area,format=ya8", "-frames:v", "1"]),
  );
  let sw = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i + 1 < px.length; i += 2) {
    const y = px[i] / 255;
    const a = px[i + 1] / 255;
    sw += a;
    s1 += a * y;
    s2 += a * y * y;
  }
  const m = sw ? s1 / sw : 0.5;
  return [m, Math.sqrt(Math.max(0, (sw ? s2 / sw : 0) - m * m))];
}

/** The room's surfaces (shares of the recording) in layout px, through the picture `pic` draws of it: the part of
 *  each inside the picture, kept when at least `minW` of the frame's width of it is left. */
export function surfacesInFrame(
  surfaces: { y: number; x0: number; x1: number; score: number; gap: number | null }[],
  info: { width: number; height: number },
  pic: { crop: { x: number; y: number; w: number; h: number }; dst: { x: number; y: number; w: number; h: number } },
  frameW: number,
  minW = 0.03,
): LayoutSurface[] {
  const kx = pic.dst.w / pic.crop.w;
  const ky = pic.dst.h / pic.crop.h;
  const X = (nx: number) => pic.dst.x + (nx * info.width - pic.crop.x) * kx;
  const Y = (ny: number) => pic.dst.y + (ny * info.height - pic.crop.y) * ky;
  const out: LayoutSurface[] = [];
  for (const s of surfaces) {
    const y = Y(s.y);
    if (y < pic.dst.y || y > pic.dst.y + pic.dst.h) continue;
    const x0 = Math.max(pic.dst.x, X(s.x0));
    const x1 = Math.min(pic.dst.x + pic.dst.w, X(s.x1));
    if (x1 - x0 < minW * frameW) continue;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    out.push({
      y: r1(y),
      x0: r1(x0),
      x1: r1(x1),
      score: s.score,
      gap: s.gap == null ? null : r1(s.gap * info.height * ky),
    });
  }
  return out;
}

/** Stamp props.plate and props.imageLuma on each collage with grade=match (the default), and props.surfaces and
 *  props.light on each with look=cutout. */
export function measureCollagePlates(composition: Composition, ctx: EvalContext, publicDir: string): void {
  const fps = ctx.fps ?? FPS;
  const cell = PLATE.cell;
  const gw = Math.ceil(composition.width / cell);
  const gh = Math.ceil(composition.height / cell);
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      if (entry.component !== "collage") continue;
      const p = entry.props as {
        grade?: string;
        look?: string;
        images?: { src: string }[];
        plate?: PlateGrid;
        imageLuma?: Record<string, [number, number]>;
        surfaces?: LayoutSurface[];
        light?: { dx: number; dy: number };
        soft?: number;
      };
      if (!p.images) continue;
      const pic = picturesAtFrame(composition, collageRefFrame(entry, fps), ctx)
        .filter((o) => !o.still && o.dst.w > 0 && o.dst.h > 0)
        .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h)[0];
      if (p.look === "cutout" && pic) {
        const info = ctx.sources[pic.src];
        const room = info
          ? roomSurfaces(path.resolve(publicDir, pic.src), (info.frames ?? 0) / Math.max(1, info.fps))
          : undefined;
        if (room && info) {
          p.surfaces = surfacesInFrame(room.surfaces, info, pic, composition.width);
          p.light = room.light;
          p.soft = room.soft;
        }
      }
      if (p.grade === "off") continue;
      const lum: Record<string, [number, number]> = {};
      for (const im of p.images) {
        const file = path.resolve(publicDir, im.src);
        try {
          lum[im.src] = imageLuma(file);
        } catch {
          // not readable: that image is drawn as it is
        }
      }
      p.imageLuma = lum;
      if (!pic) continue;
      const file = path.resolve(publicDir, pic.src);
      const dw = Math.max(1, Math.round(pic.dst.w / cell));
      const dh = Math.max(1, Math.round(pic.dst.h / cell));
      const c = pic.crop;
      let bytes: Buffer;
      try {
        const st = fs.statSync(file);
        bytes = cached(
          `vid:${file}:${st.mtimeMs}@${pic.srcTimeMs.toFixed(0)}:${[c.x, c.y, c.w, c.h].map(Math.round).join(",")}:${dw}x${dh}`,
          () =>
            ffmpeg([
              "-ss",
              (pic.srcTimeMs / 1000).toFixed(3),
              "-i",
              file,
              "-frames:v",
              "1",
              "-vf",
              `crop=${Math.round(c.w)}:${Math.round(c.h)}:${Math.round(c.x)}:${Math.round(c.y)},scale=${dw}:${dh}:flags=area,format=gray`,
            ]),
        );
      } catch {
        continue;
      }
      const out = new Uint8Array(gw * gh);
      const gx0 = Math.round(pic.dst.x / cell);
      const gy0 = Math.round(pic.dst.y / cell);
      for (let y = 0; y < dh; y++)
        for (let x = 0; x < dw; x++) {
          const X = gx0 + x;
          const Y = gy0 + y;
          if (X >= 0 && Y >= 0 && X < gw && Y < gh) out[Y * gw + X] = bytes[y * dw + x] ?? 0;
        }
      p.plate = { w: gw, h: gh, cell, luma: Buffer.from(out).toString("base64") };
    }
  save();
}
