// Photo cards at compile (docs/photo-cards.md): each card's photo gets its person matte (Apple Vision on the still,
// subject=any for its subject lift, or the cue's matte= mask; src/tools/still-matte.ts, cached by the image's
// hash), stamped on the entry as props.matte (the PNG's public path, its size, the person's and the faces' boxes)
// and props.grid (the person's coverage over card space, for the layout: src/compositor/photo-card.ts cardGrid);
// its clean background plate (src/tools/photo-plate.ts, or plate=) as props.plate, with depth=map the plate's slices
// by its depth map (src/tools/depth-map.ts) as props.slices; and the vignette still as
// props.vignette. Without a matte (not a Mac), the card is one plane with every line in front.
//
// A freeze card (`photo-card @freeze`, docs/photo-cards.md § Freeze cards) first gets its image: the camera's frame
// at the cue, read from the recording (src/tools/freeze-frame.ts), with the recording's own matte at that frame when
// it has one; then it is a photo card like any other.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  cardGrid,
  cardOrigin,
  coverCrop,
  OUTPAINT_MOVE,
  outpaintMove,
  realCrop,
  TRUCK,
  truckMove,
  type PhotoCardProps,
} from "./compositor/photo-card";
import { makeFileAtomic } from "./lib/atomic";
import { sharedOutDir, toPublicPath } from "./paths";
import { MatteUnavailableError } from "./tools/matte";
import { ensureDepthMap, ensureDepthSlices, ensureNearMatte } from "./tools/depth-map";
import { ensurePlate, nearPlate } from "./tools/photo-plate";
import { ensureFreezeFrame } from "./tools/freeze-frame";
import { ensureStillMatte, readGrey, type StillMatte } from "./tools/still-matte";
import { FREEZE_SRC } from "./verb-registry";
import type { Composition } from "./types/composition";

export function applyPhotoCards(
  composition: Composition,
  o: { projectDir: string; outDir: string; log?: (s: string) => void },
): Composition {
  const cards = composition.layers.flatMap((l) => l.entries).filter((e) => e.component === "photo-card");
  if (!cards.length) return composition;
  const analysisDir = sharedOutDir(o.projectDir, o.outDir, "analysis");
  // freeze cards with no camera to freeze: left out, or the render would read "@freeze" as a file
  const unfrozen = new Set<unknown>();
  for (const e of cards) {
    const p = e.props as unknown as PhotoCardProps & {
      matteFile?: string;
      plateFile?: string;
      subject?: "any";
    };
    // a freeze card: the camera's frame at the cue becomes the card's image
    let recordingMatte: string | undefined;
    if (p.src === FREEZE_SRC) {
      const f = ensureFreezeFrame(composition, e, p.freeze?.atMs ?? 0, {
        projectDir: o.projectDir,
        analysisDir,
        log: o.log,
      });
      if (!f) {
        o.log?.(
          `Photo card @freeze at ${(e.startMs / 1000).toFixed(2)}s: no camera on screen there to freeze (a deck or ` +
            `a slide is not frozen), so the card is left out: cut to the camera for it (> active head)`,
        );
        unfrozen.add(e);
        continue;
      }
      // the camera not the picture (a PiP, a slide's hole): the card grows from its box to the whole frame
      const w = f.live.in.dst.w / composition.width;
      const h = f.live.in.dst.h / composition.height;
      if (w * h < 0.9)
        o.log?.(
          `Photo card @freeze at ${(e.startMs / 1000).toFixed(2)}s: freezes ${path.basename(f.src)}, which is ` +
            `${Math.round(w * 100)}% × ${Math.round(h * 100)}% of the frame there, so the card grows from its box`,
        );
      p.src = toPublicPath(o.projectDir, f.file);
      p.freeze = { atMs: p.freeze?.atMs ?? 0, live: f.live, effects: f.effects };
      recordingMatte = f.matte;
    }
    const image = path.resolve(o.projectDir, p.src);
    if (!existsSync(image)) {
      o.log?.(`Photo card: ${p.src} is not there`);
      continue;
    }
    // an outpainted photo (`just prep outpaint`) has its made pixels' mask beside it, <name>.mask.png: the layout
    // counts no person there, and the card softens them (PhotoCardProps.made)
    const made = image.replace(/\.[^.]+$/, ".mask.png");
    const madeMask = made !== image && existsSync(made) ? made : undefined;
    const userMask = p.matteFile ? path.resolve(o.projectDir, p.matteFile) : recordingMatte;
    if (userMask && !existsSync(userMask)) throw new Error(`photo-card matte=${p.matteFile}: no such file`);
    let json: string;
    let faces: StillMatte["faces"] | undefined;
    try {
      json = ensureStillMatte(image, { analysisDir, userMask, subject: p.subject, log: o.log });
      // the recording's matte has no face boxes, and the framing and the layout want them: Vision's, on the frame
      if (recordingMatte && !p.matteFile) {
        const still = ensureStillMatte(image, { analysisDir, subject: p.subject, log: o.log });
        faces = (JSON.parse(readFileSync(still, "utf-8")) as StillMatte).faces;
        if (p.freeze) p.freeze.matte = toPublicPath(o.projectDir, recordingMatte);
      }
    } catch (err) {
      if (!(err instanceof MatteUnavailableError)) throw err;
      o.log?.(`Photo card: ${path.basename(p.src)} has no person matte, so its lines are all in front: ${err.message}`);
      continue;
    }
    const m = JSON.parse(readFileSync(json, "utf-8")) as StillMatte;
    if (faces) m.faces = faces;
    const png = path.join(path.dirname(json), m.file);
    // an outpainted photo's record (<name>.json): where the real photo sits, for a planned move (move=, default
    // OUTPAINT_MOVE), unless the cue sets the framing or the push
    const record = image.replace(/\.[^.]+$/, ".json");
    const placed =
      madeMask && existsSync(record)
        ? (JSON.parse(readFileSync(record, "utf-8")) as { placed?: [number, number, number, number] }).placed
        : undefined;
    const planned = !p.frame && !p.push && !p.zoomOrigin && !p.freeze;
    const move = p.move ?? (placed ? OUTPAINT_MOVE : undefined);
    if (planned && placed && move === "pull") {
      const pull = outpaintMove(m.size[0], m.size[1], composition.width, composition.height, placed, m);
      if (pull) {
        p.frame = pull.frame;
        p.push = pull.push;
        p.zoomOrigin = pull.origin;
        p.drift = p.drift ?? [0, 0];
        p.pullOut = true;
      }
    }
    // an outpainted photo's truck is an arc: it starts on the real pixels' framing, pulls out a little
    // (TRUCK.pull) into the made margin and goes sideways while it does
    if (planned && placed && move === "truck") {
      const pull = outpaintMove(m.size[0], m.size[1], composition.width, composition.height, placed, m, TRUCK.pull);
      if (pull) {
        p.frame = pull.frame;
        p.push = pull.push;
        p.zoomOrigin = pull.origin;
        p.pullOut = true;
      } else {
        const r = realCrop(composition.width, composition.height, placed, m);
        p.frame = [r.x / m.size[0], r.y / m.size[1], r.w / m.size[0]];
      }
    }
    const crop = coverCrop(m.size[0], m.size[1], composition.width, composition.height, m, p.frame);
    const matteGrey = readGrey(png);
    // the layout counts no person in made pixels: what hides a letter is the photo's own subject
    if (madeMask) {
      const made = readGrey(madeMask);
      if (made.w === matteGrey.w && made.h === matteGrey.h)
        matteGrey.px = matteGrey.px.map((v, i) => (made.px[i] > 128 ? 0 : v));
    }
    const grid = cardGrid(matteGrey, crop, composition.width, composition.height);
    p.matte = { src: toPublicPath(o.projectDir, png), size: m.size, person: m.person, faces: m.faces };
    p.made = madeMask ? toPublicPath(o.projectDir, madeMask) : undefined;
    // move=truck: sideways over the hold, within the photo (an outpainted one's made margin included)
    const arc = p.pullOut && move === "truck";
    if (move === "truck" && (arc || (!p.push && !p.drift && !p.freeze))) {
      const t = truckMove(
        m.size[0],
        m.size[1],
        composition.width,
        composition.height,
        crop,
        cardOrigin(p, crop, composition.width, composition.height),
        arc ? p.push![1] : undefined,
        cardOrigin({ ...p, zoomOrigin: undefined }, crop, composition.width, composition.height)[0],
      );
      if (t) {
        p.push = arc ? p.push : t.push;
        p.drift = t.drift;
        p.plateRoom = t.room;
      } else o.log?.(`Photo card: ${path.basename(p.src)} has no room beside its framing for move=truck`);
    }
    p.grid = { w: grid.w, h: grid.h, cell: grid.cell, px: Buffer.from(grid.px).toString("base64") };
    const userPlate = p.plateFile ? path.resolve(o.projectDir, p.plateFile) : undefined;
    if (userPlate && !existsSync(userPlate)) throw new Error(`photo-card plate=${p.plateFile}: no such file`);
    const plate = ensurePlate(image, { analysisDir, matte: png, userPlate, log: o.log });
    p.plate = { src: toPublicPath(o.projectDir, plate.file), how: plate.how };
    if (p.depth === "map") {
      const depth = ensureDepthMap(plate.file, { analysisDir, log: o.log });
      p.slices = depth
        ? ensureDepthSlices(depth, analysisDir).map((sl) => ({
            src: toPublicPath(o.projectDir, sl.file),
            near: sl.near,
            size: sl.size,
          }))
        : undefined;
    }
    // the near layer (fg=auto): what is nearer than the person, from the photo's own depth map
    if (p.fg !== "off") {
      const depth = ensureDepthMap(image, { analysisDir, log: o.log });
      const face = m.faces.length ? [...m.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0] : undefined;
      const near = depth ? ensureNearMatte(depth, png, face, analysisDir) : undefined;
      if (near) {
        const g = cardGrid(readGrey(near.file), crop, composition.width, composition.height);
        // the plate with the near objects taken out as well: the near layer moves ahead of them, and would
        // otherwise leave their copy on the plate showing at its edge
        const clean = nearPlate(plate.file, near.file, { analysisDir, log: o.log });
        p.near = {
          src: toPublicPath(o.projectDir, near.file),
          personOnly: toPublicPath(o.projectDir, near.personOnly),
          plate: toPublicPath(o.projectDir, clean),
          grid: { w: g.w, h: g.h, cell: g.cell, px: Buffer.from(g.px).toString("base64") },
        };
      }
    }
    const vignette = ensureVignette(analysisDir);
    p.vignette = { src: toPublicPath(o.projectDir, vignette), size: VIGNETTE.size };
  }
  if (unfrozen.size)
    for (const layer of composition.layers) layer.entries = layer.entries.filter((x) => !unfrozen.has(x));
  return composition;
}

/** The vignette over a card's plate: black, clear in the middle, opaque at the corners (a still, stretched); drawn at
 *  the theme's vignette (CardTheme.vignette: 0.72 by default) */
const VIGNETTE = { size: [480, 270] as [number, number], alpha: 1, inner: 0.35, version: 2 };

function ensureVignette(dir: string): string {
  const out = path.join(dir, `photo-card-vignette-${VIGNETTE.version}.png`);
  if (existsSync(out)) return out;
  const [w, h] = VIGNETTE.size;
  // r: 0 at the centre, 1 at a corner; the alpha a smooth ramp from `inner` out
  const r = `hypot((X-${w / 2})/${w / 2},(Y-${h / 2})/${h / 2})/1.4142`;
  const u = `clip((${r}-${VIGNETTE.inner})/${1 - VIGNETTE.inner},0,1)`;
  makeFileAtomic(out, (tmp) => {
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=black:s=${w}x${h},format=rgba`,
      "-vf",
      `geq=r=0:g=0:b=0:a='255*${VIGNETTE.alpha}*pow(${u},1.6)'`,
      "-frames:v",
      "1",
      tmp,
    ]);
  });
  return out;
}
