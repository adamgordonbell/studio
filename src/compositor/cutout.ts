// A deck hole drawn as a cut-out (<Hole cutout>, docs/deck-spec.md § Layers in a hole): the camera in the hole is
// drawn as its person over the slide, not as the whole picture. The region's box says where the line is (box.cut, a
// share of the box's height): below it the whole picture, above it only the person, so the head breaks out of a band
// whose top is the line; at 1 the person alone (a green screen). Runs after insertOccluders, so the picture op it
// trims is the one the occluders (the person drawn again over a <Behind> pass) were copied from.
import type { Composition } from "../types/composition";
import { msToFrame } from "./frames";
import { matteFrameAt } from "./matte";
import type { OccludeContext } from "./occlude";
import { isPicture, type DrawOp, type Op, type OccluderOp } from "./types";
import { regionAt, regionId } from "../regions/regions";

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

/** How soft the line is, layout px on a 1920-tall frame: the street fades out over this much above the line. */
const LINE_SOFT = 28;

export function cutHoles(ops: Op[], composition: Composition, frame: number, fps: number, ctx: OccludeContext): Op[] {
  const out: Op[] = [];
  for (const [i, o] of ops.entries()) {
    if (!isPicture(o) || o.decodeOnly || o.plane) {
      out.push(o);
      continue;
    }
    const entry = composition.layers.find((l) => l.name === o.layer)?.entries[o.entry];
    const props = entry?.props as (Record<string, unknown> & { mattes?: Record<string, string> }) | undefined;
    // regionAt counts frames from the entry's start, as the entry's own ops did
    const box = props && regionId(props.pos) ? regionAt(props, frame - msToFrame(entry!.startMs, fps), fps) : null;
    const cut = box?.cut ?? 0;
    const key = props?.mattes?.person;
    const index = key ? ctx.mattes?.[key] : undefined;
    const info = ctx.sources[o.src];
    const f = index && matteFrameAt(index, o.srcTimeMs);
    if (!box || cut <= 0 || !key || !index || !info || !f) {
      out.push(o);
      continue;
    }
    // the person: this picture through its matte, unless insertOccluders already draws it again further up
    const drawn = ops.some((q, j) => j > i && q.kind === "occluder" && q.layer === o.layer && q.entry === o.entry);
    const kx = index.size[0] / info.width;
    const ky = index.size[1] / info.height;
    const { kind: _k, border: _b, shadow: _s, behind: _bh, ...picture } = o;
    const person: OccluderOp = {
      ...picture,
      kind: "occluder",
      matte: {
        name: "person",
        src: `${key.slice(0, key.lastIndexOf("/") + 1)}${f.file}`,
        srcTimeMs: f.timeMs,
        crop: { x: r3(o.crop.x * kx), y: r3(o.crop.y * ky), w: r3(o.crop.w * kx), h: r3(o.crop.h * ky) },
      },
    };
    const H = composition.height;
    const line = (box.y + cut * box.h) * H;
    const below = o.dst.y + o.dst.h - line;
    if (cut >= 0.999 || below <= 1) {
      // all of it cut out: keep the recording decoding, draw only the person
      out.push({ ...o, decodeOnly: true } as DrawOp);
      if (!drawn) out.push(person);
      continue;
    }
    if (line > o.dst.y) {
      // the whole picture below the line only, its top edge faded so the street ends softly
      const t = (line - o.dst.y) / o.dst.h;
      const soft = Math.min(0.5, (LINE_SOFT * H) / 1920 / below);
      const trimmed: DrawOp = {
        ...o,
        crop: { ...o.crop, y: r3(o.crop.y + t * o.crop.h), h: r3(o.crop.h * (1 - t)) },
        dst: { ...o.dst, y: r3(line), h: r3(below) },
        fade: { ...o.fade, top: r3(soft) },
      };
      out.push(trimmed);
    } else out.push(o);
    if (!drawn) out.push(person);
  }
  return out;
}
