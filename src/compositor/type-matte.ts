// The person matte under each editorial type block, for its layout (./type-layout.ts scores where its lines go by
// how much of each word the person would hide). A few frames of the block's lifetime, read from the matte files
// (src/tools/matte.ts makes them at compile) through the picture that shows the recording, onto a coarse grid in
// output pixels: props.matteGrid. Node only (ffmpeg); runs once before the draw list is written (src/render/native.ts).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Composition } from "../types/composition";
import { type EvalContext, FPS, picturesAtFrame } from "./evaluate";
import { matteFrameAt } from "./matte";
import { OCCLUSION } from "./type-layout";
import { collageRefFrame } from "./collage-layout";
import { type TypeProps, wantsAutoGlow } from "./type";

/** A block's matte samples: `frames` grids of `w`×`h` cells (each `cell` output px square), 0–255 person coverage. */
export interface MatteGrid {
  w: number;
  h: number;
  cell: number;
  tMs: number[];
  /** base64, a byte per cell, row by row */
  frames: string[];
}

/** Matte reads already made, by file (a seek into an H.264 matte costs a second): `<dir>/type-grid.json`. */
const reads = new Map<string, Record<string, string>>();
function cacheFor(file: string): Record<string, string> {
  const at = path.join(path.dirname(file), "type-grid.json");
  let c = reads.get(at);
  if (!c) {
    try {
      c = JSON.parse(fs.readFileSync(at, "utf8")) as Record<string, string>;
    } catch {
      c = {};
    }
    reads.set(at, c);
  }
  return c;
}
function saveCaches(): void {
  for (const [at, c] of reads)
    try {
      fs.writeFileSync(at, JSON.stringify(c));
    } catch {
      // a read-only analysis dir: read again next time
    }
}

/** One matte frame, its `crop` (matte px) scaled to `w`×`h`, grey bytes. */
function readMatte(
  file: string,
  timeMs: number,
  crop: { x: number; y: number; w: number; h: number },
  w: number,
  h: number,
) {
  const cache = cacheFor(file);
  const key = `${path.basename(file)}@${timeMs.toFixed(1)}:${[crop.x, crop.y, crop.w, crop.h].map(Math.round).join(",")}:${w}x${h}`;
  if (cache[key]) return Buffer.from(cache[key], "base64");
  const got = readMatteFresh(file, timeMs, crop, w, h);
  cache[key] = got.toString("base64");
  return got;
}
function readMatteFresh(
  file: string,
  timeMs: number,
  crop: { x: number; y: number; w: number; h: number },
  w: number,
  h: number,
  format: "gray" | "rgb24" = "gray",
) {
  const vf = `crop=${Math.round(crop.w)}:${Math.round(crop.h)}:${Math.round(crop.x)}:${Math.round(crop.y)},scale=${w}:${h}:flags=area,format=${format}`;
  return execFileSync(
    "ffmpeg",
    ["-v", "error", "-ss", (timeMs / 1000).toFixed(3), "-i", file, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-"],
    { maxBuffer: 1 << 26 },
  );
}

/** The biggest moving picture at frame n (the camera, as a rule). */
function biggestPicture(composition: Composition, n: number, ctx: EvalContext) {
  return picturesAtFrame(composition, n, ctx)
    .filter((o) => !o.still && o.dst.w > 0 && o.dst.h > 0)
    .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h)[0];
}

/** One frame of the picture itself, its `crop` (source px) scaled to `w`×`h`, grey bytes (luma) or RGB, cached
 *  beside the matte `near`: how bright the background is under the type (./type.ts contrast), and its colour for
 *  glow=auto (./type.ts GLOW). */
function readLuma(
  near: string,
  file: string,
  timeMs: number,
  crop: { x: number; y: number; w: number; h: number },
  w: number,
  h: number,
  format: "gray" | "rgb24" = "gray",
) {
  const cache = cacheFor(near);
  const key = `${format === "gray" ? "luma" : "rgb"}:${path.basename(file)}@${timeMs.toFixed(1)}:${[crop.x, crop.y, crop.w, crop.h].map(Math.round).join(",")}:${w}x${h}`;
  if (cache[key]) return Buffer.from(cache[key], "base64");
  const got = readMatteFresh(file, timeMs, crop, w, h, format);
  cache[key] = got.toString("base64");
  return got;
}

/** Stamp props.matteGrid on each type block that may go behind the person. */
export function measureTypeMattes(composition: Composition, ctx: EvalContext, publicDir: string): void {
  const fps = ctx.fps ?? FPS;
  const cell = OCCLUSION.cellPx;
  const W = composition.width;
  const H = composition.height;
  const gw = Math.ceil(W / cell);
  const gh = Math.ceil(H / cell);
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      // editorial type and image collages (./collage-layout.ts) both place by the matte
      if (entry.component !== "type" && entry.component !== "collage") continue;
      const p = entry.props as unknown as TypeProps & { matteGrid?: MatteGrid; lumaGrid?: MatteGrid };
      if (!p.behind?.includes("person")) continue;
      const colored = wantsAutoGlow(p);
      const n = OCCLUSION.samples;
      const t0 = entry.startMs + 150;
      const t1 = entry.endMs - 200;
      const grid: MatteGrid = { w: gw, h: gh, cell, tMs: [], frames: [] };
      // a collage is pinned to the scene as its first frame frames it (./collage.ts): the person's moves over the
      // block, seen through that frame's crop and box, not the camera's
      const ref =
        entry.component === "collage" ? biggestPicture(composition, collageRefFrame(entry, fps), ctx) : undefined;
      const luma: MatteGrid = { w: gw, h: gh, cell, tMs: [], frames: [] };
      const color: MatteGrid = { w: gw, h: gh, cell, tMs: [], frames: [] };
      for (let k = 0; k < n; k++) {
        const tMs = t1 > t0 ? t0 + ((t1 - t0) * k) / Math.max(1, n - 1) : entry.startMs;
        const frame = Math.round((tMs / 1000) * fps);
        const pics = picturesAtFrame(composition, frame, ctx)
          .filter((o) => !o.still && o.dst.w > 0 && o.dst.h > 0)
          .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h);
        const out = new Uint8Array(gw * gh);
        const lum = new Uint8Array(gw * gh);
        const rgb = new Uint8Array(gw * gh * 3);
        let any = false;
        let lit = false;
        let tinted = false;
        for (const pic of pics) {
          const props = composition.layers.find((l) => l.name === pic.layer)?.entries[pic.entry]?.props as
            | { mattes?: Record<string, string> }
            | undefined;
          const key = props?.mattes?.person;
          const index = key ? ctx.mattes?.[key] : undefined;
          const info = ctx.sources[pic.src];
          if (!key || !index || !info) continue;
          const f = matteFrameAt(index, pic.srcTimeMs);
          if (!f) continue;
          const view = ref?.src === pic.src ? ref : pic;
          const kx = index.size[0] / info.width;
          const ky = index.size[1] / info.height;
          // the picture's box on the grid, clipped to the frame
          const gx0 = Math.round(view.dst.x / cell);
          const gy0 = Math.round(view.dst.y / cell);
          const dw = Math.max(1, Math.round(view.dst.w / cell));
          const dh = Math.max(1, Math.round(view.dst.h / cell));
          const file = path.resolve(publicDir, `${key.slice(0, key.lastIndexOf("/") + 1)}${f.file}`);
          let bytes: Buffer;
          try {
            bytes = readMatte(
              file,
              f.timeMs,
              { x: view.crop.x * kx, y: view.crop.y * ky, w: view.crop.w * kx, h: view.crop.h * ky },
              dw,
              dh,
            );
          } catch {
            continue;
          }
          // the background's brightness, for type's automatic contrast (./type.ts): type blocks only, so another
          // component measured here for its matte (a collage, say) does not read a picture frame it has no use for
          let picLuma: Buffer | undefined;
          let picRgb: Buffer | undefined;
          if (entry.component === "type")
            try {
              picLuma = readLuma(file, path.resolve(publicDir, pic.src), pic.srcTimeMs, pic.crop, dw, dh);
              if (colored)
                picRgb = readLuma(file, path.resolve(publicDir, pic.src), pic.srcTimeMs, pic.crop, dw, dh, "rgb24");
            } catch {
              // no picture read: no contrast (and no glow colour) for this frame
            }
          for (let y = 0; y < dh; y++)
            for (let x = 0; x < dw; x++) {
              const X = gx0 + x;
              const Y = gy0 + y;
              if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
              out[Y * gw + X] = Math.max(out[Y * gw + X], bytes[y * dw + x] ?? 0);
              if (picLuma) lum[Y * gw + X] = picLuma[y * dw + x] ?? 0;
              if (picRgb) for (let k = 0; k < 3; k++) rgb[(Y * gw + X) * 3 + k] = picRgb[(y * dw + x) * 3 + k] ?? 0;
            }
          any = true;
          lit = !!picLuma;
          tinted = !!picRgb;
          break; // the biggest picture with a matte: the speaker
        }
        if (!any) continue;
        grid.tMs.push(Math.round(tMs));
        grid.frames.push(Buffer.from(out).toString("base64"));
        if (lit) {
          luma.tMs.push(Math.round(tMs));
          luma.frames.push(Buffer.from(lum).toString("base64"));
        }
        if (lit && tinted) {
          color.tMs.push(Math.round(tMs));
          color.frames.push(Buffer.from(rgb).toString("base64"));
        }
      }
      if (grid.frames.length) p.matteGrid = grid;
      if (luma.frames.length) p.lumaGrid = luma;
      // glow=auto's colour lines up with the matte frame by frame only when every frame read it
      if (color.frames.length && color.frames.length === grid.frames.length) p.colorGrid = color;
    }
  saveCaches();
}
