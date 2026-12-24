// The slow zoom as a 2.5D camera move (docs/parallax.md). A locked-off desk shot is drawn as two planes: the room
// (the recording itself, with a clean plate of the room cut in where the person is) and the person (the recording
// through its matte). A push scales the person by the whole zoom and the room by less (`parallax=`), so the person
// comes forward against the room and the shot reads as a camera dollying in. The room can be out of focus (`dof=`).
//
//   room     the camera's picture op at the room's scale (and blur)                  what is around the person live
//   (hide)   the clean plate, same geometry, through the near mask grown             the room behind a near object
//   plate    the clean plate, same geometry, through the matte grown and feathered   the room behind the person
//   person   the camera's picture op at the person's scale, through the matte eroded the person, in front
//   near     the plate as built (the near object in it), through the near mask, at   a mic arm in front of the person
//            the near scale (past the person's as far as the room's falls short)
//
// The person's plane is the camera op evaluate() has always drawn (the slow zoom as it was): with no matte frame or
// no plate at this time the frame is that op alone, so nothing breaks where the analysis is missing.
import { matteFrameAt, type MatteIndex } from "./matte";
import type { DrawOp, Effect, GradeEffect, OccluderOp, Op, Rect, SourceInfo } from "./types";
import type { CameraDepth, PlaneBlur } from "./video-geometry";

/** The recording's clean plate, as compile stamps it on the camera's entries (src/parallax.ts). */
export interface PlateRef {
  /** the plate image (public path): the room with the person removed, the recording's framing and aspect */
  src: string;
  /** per channel, what the plate is multiplied by to match this entry's stretch of the recording (exposure drifts
   *  over a take); absent = 1 */
  gain?: [number, number, number];
  /** a static object nearer than the person (a mic arm), found on the plate (src/tools/helpers/plate-near.py): `src` is the
   *  plate with it still in (`src` above has it painted out), `mask` a grey image the plate's size, white on it */
  near?: { src: string; mask: string };
}

/** Matte edges, px of a 1080-tall frame. The person's edge is pulled in a little, so the room the matte's soft edge
 *  carries (it sits a few px off where the room plane now is) shows less; the plate's is pushed out past the room's
 *  own picture of the person, plus three blur sigmas when the room is blurred (the person smears that far). */
export const EDGES = {
  personErode: 1.5,
  personFeather: 1,
  plateGrow: 12,
  plateFeather: 4,
  /** the near object: its own edge pulled in a little, and the room's picture of it covered a little past it */
  nearErode: 1,
  nearFeather: 1.5,
  hideGrow: 8,
  hideFeather: 3,
};

const r3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Below this growth across the shutter a plane gets no zoom blur: under 2 px of streak in a 1080p frame's corner. */
const MIN_ZOOM_BLUR = 0.0015;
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
  /** and at the near layer's */
  near?: { crop: Rect; dst: Rect };
  depth: CameraDepth;
  /** the zoom blur's centre (the point the camera scales about: the eyes), its clear radius (the face's height),
   *  layout px, and the prefix of its groups (the layer's name): see `mb` below */
  zoomBlur: { cx: number; cy: number; clear: number; group: string };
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
  const unit = H / 1080;
  // motion blur per plane (`mblur=`), from its travel over a frame: a zoom blur about the eyes for its change of
  // scale, the ops of one plane (the room and the plate over it; the person; the near layer) blurred as one layer
  // (renderer/src/zoomblur.rs), and a directional layer blur for its drift
  const zb = o.zoomBlur;
  const mb = (p: PlaneBlur | undefined, plane: string): Effect[] => [
    ...(p && (p.drift[0] > 0.3 || p.drift[1] > 0.3)
      ? [
          {
            type: "blur" as const,
            sigmaX: r3(p.drift[0] * unit),
            sigmaY: r3(p.drift[1] * unit),
            stage: "layer" as const,
          },
        ]
      : []),
    ...(p && p.zoom >= MIN_ZOOM_BLUR
      ? [
          {
            type: "zoomBlur" as const,
            group: `${zb.group}:zoom:${plane}`,
            cx: r3(zb.cx),
            cy: r3(zb.cy),
            amount: p.zoom,
            clear: r3(zb.clear),
          },
        ]
      : []),
  ];
  if (!key || !index || !f || !plate || !plateInfo || !info || person.still)
    return [{ ...person, effects: [...person.effects, ...mb(depth.mblur?.person, "person")] }];

  const sigma = r3(depth.blur * unit);
  const blur: Effect[] = sigma > 0 ? [{ type: "blur", sigmaX: sigma, sigmaY: sigma, stage: "content" }] : [];
  const matteSrc = `${key.slice(0, key.lastIndexOf("/") + 1)}${f.file}`;
  const mk = [index.size[0] / info.width, index.size[1] / info.height] as const;

  // free (an arc): the person goes where the drift takes them, the plate filling the strip they leave
  const personDst = depth.free
    ? { ...person.dst, x: person.dst.x + depth.personShift[0] * W, y: person.dst.y + depth.personShift[1] * H }
    : shiftCovering(person.dst, depth.personShift[0] * W, depth.personShift[1] * H, W, H);
  const roomDst = shiftCovering(o.room.dst, depth.bgShift[0] * W, depth.bgShift[1] * H, W, H);
  const { kind: _k, behind: _b, border: _bo, shadow: _s, ...picture } = person;

  const room: DrawOp = {
    ...person,
    crop: o.room.crop,
    dst: { x: r3(roomDst.x), y: r3(roomDst.y), w: r3(roomDst.w), h: r3(roomDst.h) },
    effects: [...person.effects.filter((e) => e.type !== "teeth"), ...blur, ...mb(depth.mblur?.room, "room")],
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
    effects: [...plateEffects(person.effects, plate.gain), ...blur, ...mb(depth.mblur?.room, "room")],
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
    effects: [...person.effects, ...mb(depth.mblur?.person, "person")],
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
  const near = plate.near;
  const nearInfo = near ? o.sources[near.mask] : undefined;
  if (!near || !o.near || !nearInfo) return [room, plateOp, personOp];

  // the mask is the plate's size
  const nk = [plateInfo.width / info.width, plateInfo.height / info.height] as const;
  const stillMatte = (crop: Rect, grow: number, feather: number) => ({
    name: "near",
    src: near.mask,
    srcTimeMs: 0,
    still: true,
    crop: scaleRect(crop, nk[0], nk[1]),
    grow: r3(grow * unit),
    feather: r3(feather * unit),
  });
  const hide: OccluderOp = {
    ...plateOp,
    plane: "plate",
    matte: stillMatte(o.room.crop, EDGES.hideGrow + 3 * depth.blur, EDGES.hideFeather),
  };
  const nearDst = shiftCovering(o.near.dst, depth.nearShift[0] * W, depth.nearShift[1] * H, W, H);
  const nearOp: OccluderOp = {
    ...plateOp,
    src: near.src,
    crop: scaleRect(o.near.crop, nk[0], nk[1]),
    dst: { x: r3(nearDst.x), y: r3(nearDst.y), w: r3(nearDst.w), h: r3(nearDst.h) },
    plane: "near",
    // the plate's grade and dof, not the room's motion blur: the near layer has its own
    effects: [
      ...plateOp.effects.filter((e) => !(e.type === "blur" && e.stage === "layer") && e.type !== "zoomBlur"),
      ...mb(depth.mblur?.near, "near"),
    ],
    matte: stillMatte(o.near.crop, -EDGES.nearErode, EDGES.nearFeather),
  };
  return [room, hide, plateOp, personOp, nearOp];
}
