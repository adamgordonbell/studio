// Layers behind the person (docs/layers.md): after evaluate() has the frame's ops in paint order, each run of ops
// marked `behind: [person]` is followed by an occluder op for every picture under it that shows a recording with a
// person matte. The occluder is that picture op again, drawn through the matte's soft alpha, so the person covers
// the layers behind them exactly where the picture shows them: in a PiP, zoomed, moving, fading.
import type { Composition } from "../types/composition";
import { matteFrameAt, type MatteIndex } from "./matte";
import type { DrawOp, Op, OccluderOp, Rect, Sources } from "./types";

export interface OccludeContext {
  sources: Sources;
  /** matte indexes by the path a picture entry's props.mattes names (src/tools/matte.ts loadMattes) */
  mattes?: Record<string, MatteIndex>;
}

const isPicture = (o: Op): o is DrawOp => o.kind === undefined || o.kind === "picture";
const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const same = (a: string[] | undefined, b: string[]): boolean =>
  !!a && a.length === b.length && a.every((x, i) => x === b[i]);

/** Where an op can paint, for skipping occluders it cannot touch; undefined when not known (assume anywhere). */
function bounds(o: Op): Rect | undefined {
  if (o.kind === "caption" || o.kind === "stroke") return undefined; // the text can run out of its box
  if (o.kind === "text") {
    // editorial type (./type.ts): its glyphs' row, an em either side, grown by its stretch and three blur sigmas
    const grow = 3 * Math.max(o.blur?.[0] ?? 0, o.blur?.[1] ?? 0);
    const tall = o.size * 1.5 * (o.stretch?.[0] ?? 1);
    const x0 = Math.min(...o.xs) - o.size - grow;
    const x1 = Math.max(...o.xs) + 2 * o.size + grow;
    return { x: x0, y: o.y - tall - grow, w: x1 - x0, h: 2 * tall + 2 * grow };
  }
  if (o.kind === "path") return undefined; // a chart's line (./chart.ts): rare behind a matte, so anywhere
  if (o.rotation) return undefined;
  const grow = o.kind !== "fill" && o.effects.some((e) => e.type === "blur") ? 1e9 : 0;
  return grow ? undefined : o.dst;
}
const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** An opaque picture that covers all of `p` that is in the frame (a cutaway over the camera): the person is hidden. */
function covers(o: Op, p: DrawOp, W: number, H: number): boolean {
  if (!isPicture(o) || o.alpha || o.still || o.opacity < 1 || o.rotation || o.clip || o.blend) return false;
  if (o.cornerRadius.rx > 0 || o.cornerRadius.ry > 0 || o.layers?.length) return false;
  const x0 = Math.max(0, p.dst.x);
  const y0 = Math.max(0, p.dst.y);
  const x1 = Math.min(W, p.dst.x + p.dst.w);
  const y1 = Math.min(H, p.dst.y + p.dst.h);
  return o.dst.x <= x0 && o.dst.y <= y0 && o.dst.x + o.dst.w >= x1 && o.dst.y + o.dst.h >= y1;
}

/** The picture op `p` again, through matte `name`, or undefined (no matte for it, or none at this frame). */
function occluderFor(p: DrawOp, name: string, at: Op, composition: Composition, ctx: OccludeContext) {
  const props = composition.layers.find((l) => l.name === p.layer)?.entries[p.entry]?.props as
    | { mattes?: Record<string, string> }
    | undefined;
  const key = props?.mattes?.[name];
  const index = key ? ctx.mattes?.[key] : undefined;
  const info = ctx.sources[p.src];
  if (!key || !index || !info || p.still) return undefined;
  const f = matteFrameAt(index, p.srcTimeMs);
  if (!f) return undefined;
  const kx = index.size[0] / info.width;
  const ky = index.size[1] / info.height;
  const { kind: _k, border: _b, shadow: _s, behind: _bh, ...picture } = p;
  const op: OccluderOp = {
    ...picture,
    kind: "occluder",
    z: at.z,
    // a push switch blurs both shots as one layer; the cutout is blurred on its own, by the same amount
    effects: p.effects.map((e) => {
      if (e.type !== "blur" || !e.group) return e;
      const { group: _g, ...own } = e;
      return own;
    }),
    matte: {
      name,
      src: `${key.slice(0, key.lastIndexOf("/") + 1)}${f.file}`,
      srcTimeMs: f.timeMs,
      crop: { x: r3(p.crop.x * kx), y: r3(p.crop.y * ky), w: r3(p.crop.w * kx), h: r3(p.crop.h * ky) },
    },
  };
  return op;
}

/**
 * The frame's ops with occluders after each run of ops marked behind the same mattes: for every picture under the
 * run (earlier in paint order) that shows a recording with that matte, that the run can reach, and that no opaque
 * picture between the two covers.
 */
export function insertOccluders(ops: Op[], composition: Composition, ctx: OccludeContext): Op[] {
  if (!ops.some((o) => o.kind !== "occluder" && o.behind?.length)) return ops;
  const out: Op[] = [];
  let runStart = 0;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    out.push(o);
    const names = o.kind === "occluder" ? undefined : o.behind;
    if (!names?.length) continue;
    const prev = ops[i - 1];
    if (i === 0 || !same(prev?.kind === "occluder" ? undefined : prev?.behind, names)) runStart = i;
    const next = ops[i + 1];
    if (next && next.kind !== "occluder" && same(next.behind, names)) continue;
    const run = ops.slice(runStart, i + 1);
    const reach = run.map(bounds);
    for (let j = 0; j < runStart; j++) {
      const p = ops[j];
      if (!isPicture(p) || p.behind?.length || p.decodeOnly) continue;
      if (reach.every((b) => b && !overlaps(b, p.dst))) continue;
      if (ops.slice(j + 1, runStart).some((k) => covers(k, p, composition.width, composition.height))) continue;
      if (p.plane === "room") {
        // a move with depth (./parallax.ts): the person is already cut out, at their own plane, just above the
        // room; between the room and the person is where a layer behind them sits, so the person comes again
        const person = ops.find(
          (q): q is OccluderOp =>
            q.kind === "occluder" && q.plane === "person" && q.layer === p.layer && q.entry === p.entry,
        );
        if (person && names.includes(person.matte.name)) {
          out.push({ ...person, z: o.z });
          // and the near object in front of them again
          const near = ops.find(
            (q): q is OccluderOp =>
              q.kind === "occluder" && q.plane === "near" && q.layer === p.layer && q.entry === p.entry,
          );
          if (near) out.push({ ...near, z: o.z });
        }
        continue;
      }
      for (const name of names) {
        const occ = occluderFor(p, name, o, composition, ctx);
        if (occ) out.push(occ);
      }
    }
  }
  return out;
}
