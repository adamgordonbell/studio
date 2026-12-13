// Photo cards at compile (docs/photo-cards.md): each card's photo gets its person matte (Apple Vision on the still,
// or the cue's matte= mask; src/tools/still-matte.ts, cached by the image's hash), stamped on the entry as
// props.matte (the PNG's public path, its size, the person's and the faces' boxes) and props.grid (the person's
// coverage over card space, for the layout: src/compositor/photo-card.ts cardGrid). Without a matte (not a Mac),
// the card is drawn with every line in front.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { cardGrid, coverCrop, type PhotoCardProps } from "./compositor/photo-card";
import { sharedOutDir, toPublicPath } from "./paths";
import { MatteUnavailableError } from "./tools/matte";
import { ensureStillMatte, readGrey, type StillMatte } from "./tools/still-matte";
import type { Composition } from "./types/composition";

export function applyPhotoCards(
  composition: Composition,
  o: { projectDir: string; outDir: string; log?: (s: string) => void },
): Composition {
  const cards = composition.layers.flatMap((l) => l.entries).filter((e) => e.component === "photo-card");
  if (!cards.length) return composition;
  const analysisDir = sharedOutDir(o.projectDir, o.outDir, "analysis");
  for (const e of cards) {
    const p = e.props as unknown as PhotoCardProps & { matteFile?: string };
    const image = path.resolve(o.projectDir, p.src);
    if (!existsSync(image)) {
      o.log?.(`Photo card: ${p.src} is not there`);
      continue;
    }
    const userMask = p.matteFile ? path.resolve(o.projectDir, p.matteFile) : undefined;
    if (userMask && !existsSync(userMask)) throw new Error(`photo-card matte=${p.matteFile}: no such file`);
    let json: string;
    try {
      json = ensureStillMatte(image, { analysisDir, userMask, log: o.log });
    } catch (err) {
      if (!(err instanceof MatteUnavailableError)) throw err;
      o.log?.(`Photo card: ${path.basename(p.src)} has no person matte, so its lines are all in front: ${err.message}`);
      continue;
    }
    const m = JSON.parse(readFileSync(json, "utf-8")) as StillMatte;
    const png = path.join(path.dirname(json), m.file);
    const crop = coverCrop(m.size[0], m.size[1], composition.width, composition.height, m);
    const grid = cardGrid(readGrey(png), crop, composition.width, composition.height);
    p.matte = { src: toPublicPath(o.projectDir, png), size: m.size, person: m.person, faces: m.faces };
    p.grid = { w: grid.w, h: grid.h, cell: grid.cell, px: Buffer.from(grid.px).toString("base64") };
  }
  return composition;
}
