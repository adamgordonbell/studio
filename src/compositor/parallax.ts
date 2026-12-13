// The slow zoom as a 2.5D camera move (docs/parallax.md). A locked-off desk shot is drawn as two planes: the room
// (the recording itself, with a clean plate of the room cut in where the person is) and the person (the recording
// through its matte). A push scales the person by the whole zoom and the room by less (`parallax=`), so the person
// comes forward against the room and the shot reads as a camera dollying in. The room can be out of focus (`dof=`).
//
//   room     the camera's picture op at the room's scale (and blur)                  what is around the person live
//   plate    the clean plate, same geometry, through the matte grown and feathered   the room behind the person
//   person   the camera's picture op at the person's scale, through the matte eroded the person, in front
//
// The person's plane is the camera op evaluate() has always drawn (the slow zoom as it was): with no matte frame or
// no plate at this time the frame is that op alone, so nothing breaks where the analysis is missing.
import { matteFrameAt, type MatteIndex } from "./matte";
import type { DrawOp, Effect, GradeEffect, OccluderOp, Op, Rect, SourceInfo } from "./types";
import type { CameraDepth } from "./video-geometry";

/** The recording's clean plate, as compile stamps it on the camera's entries (src/parallax.ts). */
export interface PlateRef {
  /** the plate image (public path): the room with the person removed, the recording's framing and aspect */
  src: string;
  /** per channel, what the plate is multiplied by to match this entry's stretch of the recording (exposure drifts
   *  over a take); absent = 1 */
  gain?: [number, number, number];
}

/** Matte edges, px of a 1080-tall frame. The person's edge is pulled in a little, so the room the matte's soft edge
 *  carries (it sits a few px off where the room plane now is) shows less; the plate's is pushed out past the room's
 *  own picture of the person, plus three blur sigmas when the room is blurred (the person smears that far). */
export const EDGES = { personErode: 1.5, personFeather: 1, plateGrow: 12, plateFeather: 4 };

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const scaleRect = (r: Rect, kx: number, ky: number): Rect => ({
  x: r3(r.x * kx),
  y: r3(r.y * ky),
  w: r3(r.w * kx),
  h: r3(r.h * ky),
});

/** Move `r` by (dx, dy), then back as far as it must to still cover the W×H frame (it is drawn there full frame). */
export function shiftCovering(r: Rect, dx: number, dy: number, W: number, H: number): Rect {
  const clamp = (at: number, size: number, frame: number) => Math.min(0, Math.max(frame - size, at));
  return {
    x: r.w >= W ? clamp(r.x + dx, r.w, W) : r.x,
    y: r.h >= H ? clamp(r.y + dy, r.h, H) : r.y,
    w: r.w,
    h: r.h,
  };
}

/** The plate's colour: the picture's grade, look and blur (not teeth: there is no mouth in the room), with the
 *  plate's match gain folded into the grade (a straight line per channel, so this is exact). */
function plateEffects(effects: Effect[], gain: [number, number, number] | undefined): Effect[] {
  const out: Effect[] = [];
  let graded = false;
  for (const e of effects) {
    if (e.type === "teeth") continue;
    if (e.type === "grade" && gain) {
      out.push({ ...e, gain: [e.gain[0] * gain[0], e.gain[1] * gain[1], e.gain[2] * gain[2]] });
      graded = true;
    } else out.push(e);
  }
  // no grade: out = (in × gain − 6) × 1 + 6 is the gain alone
  if (gain && !graded) out.unshift({ type: "grade", gain, black: 6, scale: 1 } satisfies GradeEffect);
  return out;
}

export interface ParallaxInput {
  /** the camera's op as the slow zoom draws it: the person's plane */
  person: DrawOp;
  /** the same picture placed at the room's scale */
  room: { crop: Rect; dst: Rect };
  depth: CameraDepth;
  /** the entry's props: mattes.person, plate */
  props: Record<string, unknown>;
  sources: Record<string, SourceInfo>;
  mattes?: Record<string, MatteIndex>;
  W: number;
  H: number;
}

/** The camera's three planes, or its one op when this frame has no matte or no plate. */
export function parallaxOps(o: ParallaxInput): Op[] {
  const { person, depth, W, H } = o;
  const key = (o.props.mattes as Record<string, string> | undefined)?.person;
  const index = key ? o.mattes?.[key] : undefined;
  const plate = o.props.plate as PlateRef | undefined;
  const info = o.sources[person.src];
  const plateInfo = plate ? o.sources[plate.src] : undefined;
  const f = index ? matteFrameAt(index, person.srcTimeMs) : undefined;
  if (!key || !index || !f || !plate || !plateInfo || !info || person.still) return [person];

  const unit = H / 1080;
  const sigma = r3(depth.blur * unit);
  const blur: Effect[] = sigma > 0 ? [{ type: "blur", sigmaX: sigma, sigmaY: sigma, stage: "content" }] : [];
  const matteSrc = `${key.slice(0, key.lastIndexOf("/") + 1)}${f.file}`;
  const mk = [index.size[0] / info.width, index.size[1] / info.height] as const;

  const personDst = shiftCovering(person.dst, depth.personShift[0] * W, depth.personShift[1] * H, W, H);
  const roomDst = shiftCovering(o.room.dst, depth.bgShift[0] * W, depth.bgShift[1] * H, W, H);
  const { kind: _k, behind: _b, border: _bo, shadow: _s, ...picture } = person;

  const room: DrawOp = {
    ...person,
    crop: o.room.crop,
    dst: { x: r3(roomDst.x), y: r3(roomDst.y), w: r3(roomDst.w), h: r3(roomDst.h) },
    effects: [...person.effects.filter((e) => e.type !== "teeth"), ...blur],
    plane: "room",
  };
  const plateOp: OccluderOp = {
    ...picture,
    kind: "occluder",
    src: plate.src,
    srcTimeMs: 0,
    srcFrame: 0,
    alpha: false,
    still: true,
    crop: scaleRect(o.room.crop, plateInfo.width / info.width, plateInfo.height / info.height),
    dst: room.dst,
    effects: [...plateEffects(person.effects, plate.gain), ...blur],
    plane: "plate",
    matte: {
      name: "person",
      src: matteSrc,
      srcTimeMs: f.timeMs,
      crop: scaleRect(o.room.crop, mk[0], mk[1]),
      grow: r3((EDGES.plateGrow + 3 * depth.blur) * unit),
      feather: r3(EDGES.plateFeather * unit),
    },
  };
  const personOp: OccluderOp = {
    ...picture,
    kind: "occluder",
    dst: { x: r3(personDst.x), y: r3(personDst.y), w: r3(personDst.w), h: r3(personDst.h) },
    plane: "person",
    matte: {
      name: "person",
      src: matteSrc,
      srcTimeMs: f.timeMs,
      crop: scaleRect(person.crop, mk[0], mk[1]),
      grow: r3(-EDGES.personErode * unit),
      feather: r3(EDGES.personFeather * unit),
    },
  };
  return [room, plateOp, personOp];
}
