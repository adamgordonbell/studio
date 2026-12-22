// evaluate(composition, tMs) → DrawList: one output frame as a flat list of draw ops (./types.ts).
//
// This is the Remotion renderer's layout (src/renderer/CompositionRenderer.tsx and its components) without React:
// which entries are on screen at a frame, which source frame each shows, and where. The timing and motion numbers
// come from the same pure functions the components call (switch-runs, zoom, regions, face-frame, pip-geometry,
// switch-geometry, blur); what is ported here is the part the browser did: Sequence windows, object-fit, overflow
// and transforms, resolved to rects (./rect.ts).
//
// Covered: video (full, split, stack, layout transitions, switch transitions), pip (corner and region), deck-over,
// shot, overlay, caption (a caption op per page: the text layout is the renderer's), stack (the image stack, as
// fills and stills), audio (audioTracks, once per composition). Not covered: mask and the React-drawn overlays
// (title cards, lists, …): they are counted in the header's `unsupported`. docs/native-renderer-coverage.md has
// what the real compositions use and what has been checked against Remotion.

import { drawListFonts } from "./fonts";
import type {
  CaptionProps,
  Composition,
  Layer,
  LayerEntry,
  PipTransition,
  VideoSplitLayout,
} from "../types/composition";
import type { CameraDirective, FaceBounds, Token, ZoomSegment } from "../types/timeline";
import { faceObjectPosition, faceObjectPositionStack, faceTargetX } from "../renderer/face-frame";
import { incomingTrim, planSwitches, type SegmentTiming, type SwitchPhase } from "../renderer/switch-runs";
import { entryMs, regionAt, regionId, regionMoveAt, type RegionBox } from "../regions/regions";
import { viewAt, type ZoomKeyframe } from "../screen-zoom/camera";
import { scaleAt, seamPunchAt } from "../zoom";
import { motionBlurSigmas } from "./blur";
import { cardCovers, photoCardOps } from "./photo-card";
import {
  CAPTION_CODE_FONT,
  CAPTION_FIT_WEIGHT,
  CAPTION_FONT_FILES,
  CAPTION_STYLES,
  EMPHASIS_SCALE,
  isKeyword,
  keywordScale,
  captionColors,
  captionEntrance,
  captionPageWindow,
  captionPlacement,
  captionRegion,
  captionRegionFrame,
  parseTextShadow,
  tokenState,
} from "./caption";
import { ramp } from "./ease";
import { compositionFrames, exactSrcFrame, FPS, frameToMs, leadIn, msToFrame } from "./frames";
import {
  movingCrop,
  PIP_BORDER,
  PIP_INSET,
  PIP_SHADOW,
  pipMotionAt,
  pipObjectPosition,
  pipShapeRadius,
  pipSize,
  pipZoomFor,
  regionBlur,
  zoomedCrop,
} from "./pip-geometry";
import { shotClock, shotFade, shotFocus, shotSlideX, shotZoomScale } from "./shot-geometry";
import { STACK_CARD, stackBackground, stackCardAt, stackCards, stackCardSize, stackOpacity } from "./stack-geometry";
import { fullFrameCamera } from "./video-geometry";
import { typeOps } from "./type";
import { chartOps } from "./chart";
import { cardOps, type CardEntry } from "./callout-card";
import { markOps } from "./callout-mark";
import { TITLE_COMPONENTS, titleOps } from "./titles";
import { collageOps } from "./collage";
import { clipTo, cornerRadii, fit, parsePosition, rect, scaleAbout, translate, type Placed } from "./rect";
import { incomingMotion, inWindow, outgoingMotion, switchVelocity } from "./switch-geometry";
import { isSmearType, smearEffect, smearPlace } from "./whip";
import { mouthAt, type MouthTrack } from "./mouth";
import { cutHoles } from "./cutout";
import { insertOccluders } from "./occlude";
import { parallaxOps } from "./parallax";
import type { CameraDepth } from "./video-geometry";
import type { MatteIndex } from "./matte";
import type {
  AudioTrack,
  CaptionOp,
  CaptionToken,
  DrawList,
  DrawListHeader,
  DrawOp,
  Effect,
  FillOp,
  GradeEffect,
  LookEffect,
  Op,
  OpLayer,
  Rect,
  RoundClip,
  SourceInfo,
  Sources,
  TeethEffect,
} from "./types";
import { isPicture } from "./types";

/** The frame rate a context without `fps` is evaluated at */
export { FPS };

export interface EvalContext {
  /** every source file the composition plays (./probe.ts reads them with ffprobe) */
  sources: Sources;
  fps?: number;
  /** the mouth tracks the composition's teeth effects name (props.teeth.track), by that path (src/tools/mouth.ts
   *  loadMouthTracks). A teeth effect whose track is not here draws nothing. */
  mouths?: Record<string, MouthTrack>;
  /** the matte indexes the composition's pictures name (props.mattes), by that path (src/tools/matte.ts
   *  loadMattes). A layer behind a matte that is not here is drawn in front. */
  mattes?: Record<string, MatteIndex>;
}

type Props = Record<string, unknown>;

/** The components laid out once per block around the face the pictures under them show, and so left out of the
 *  pictures they are laid out from (frameOps' `withType`). */
const laidOut = (component: string): boolean =>
  component === "type" ||
  component === "collage" ||
  component === "screenshot" ||
  component === "mark" ||
  component === "chart" ||
  TITLE_COMPONENTS.has(component);

/** Components evaluate() turns into draw ops, and audio (a track, not an op). */
export const SUPPORTED = new Set([
  ...["video", "pip", "deck-over", "shot", "overlay", "caption", "stack", "audio", "type", "collage", "photo-card"],
  ...["screenshot", "mark"],
  // animated bar and line charts (./chart.ts)
  "chart",
  // stat counters, title cards and lower thirds (./titles.ts)
  ...TITLE_COMPONENTS,
]);

// --- time ---

/**
 * The media time (ms) a video tag shows at absolute frame `n`: mounted in a Sequence from frame `from` with
 * `trimBefore` (frames at the composition's rate, fractional). Null on the frames a negative trim skips (leadIn).
 */
export function mediaTimeMs(trimBefore: number | undefined, from: number, n: number, fps: number): number | null {
  const lead = leadIn(trimBefore);
  const local = n - from - lead.from;
  if (local < 0) return null;
  return (((lead.trimBefore ?? 0) + local) / fps) * 1000;
}

/**
 * How much later than the media time the frame is picked, ms. @remotion/media shows a source frame about a
 * millisecond before its presentation time: where a 29.97 fps recording crosses a 30 fps output frame, the media
 * time lands a hair under a source frame's own (frame 55 814.995 of the file) and Remotion shows frame 55 815, not
 * the one before. Measured against Remotion's frames by two compositors: the tolerance that fits is 0.97–1.03 ms.
 */
export const FRAME_PICK_LEAD_MS = 1.0;

/**
 * The source frame on screen at a media time: the last frame whose presentation time is at or before the time
 * FRAME_PICK_LEAD_MS later, held on the last frame past the file's end.
 */
export function srcFrameAt(timeMs: number, info: SourceInfo): number {
  let i = Math.floor(((timeMs + FRAME_PICK_LEAD_MS) * info.fps) / 1000);
  if (info.frames !== undefined) i = Math.min(i, info.frames - 1);
  return Math.max(0, i);
}

// --- ops ---

interface OpParts {
  z: number;
  layer: string;
  component: string;
  entry: number;
  src: string;
  srcTimeMs: number;
  placed: Placed | null;
  radius?: { rx: number; ry: number };
  opacity?: number;
  effects?: (Effect | TeethDecl)[];
  blend?: string;
  border?: DrawOp["border"];
  shadow?: DrawOp["shadow"];
  rotation?: number;
  clip?: RoundClip;
  layers?: OpLayer[];
}

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const roundRect = (r: Rect): Rect => rect(r3(r.x), r3(r.y), r3(r.w), r3(r.h));

function sourceOf(src: string, ctx: EvalContext): SourceInfo {
  const info = ctx.sources[src];
  if (!info) throw new Error(`evaluate: no source info for "${src}" (pass it in ctx.sources; see compositor/probe.ts)`);
  return info;
}

function op(parts: OpParts, ctx: EvalContext): DrawOp[] {
  if (!parts.placed || (parts.opacity ?? 1) <= 0) return [];
  const info = sourceOf(parts.src, ctx);
  return [
    {
      z: parts.z,
      layer: parts.layer,
      component: parts.component,
      entry: parts.entry,
      src: parts.src,
      srcTimeMs: info.still ? 0 : r3(parts.srcTimeMs),
      srcFrame: info.still ? 0 : srcFrameAt(parts.srcTimeMs, info),
      alpha: !!info.alpha,
      crop: roundRect(parts.placed.crop),
      dst: roundRect(parts.placed.dst),
      cornerRadius: { rx: r3(parts.radius?.rx ?? 0), ry: r3(parts.radius?.ry ?? 0) },
      opacity: Math.min(1, parts.opacity ?? 1),
      effects: resolveEffects(parts.effects ?? [], parts.srcTimeMs, info, ctx),
      ...(parts.blend ? { blend: parts.blend } : {}),
      ...(parts.border ? { border: parts.border } : {}),
      ...(parts.shadow ? { shadow: parts.shadow } : {}),
      ...(parts.rotation ? { rotation: r3(parts.rotation) } : {}),
      ...(info.still ? { still: true } : {}),
      ...(parts.clip ? { clip: { ...roundRect(parts.clip), rx: r3(parts.clip.rx), ry: r3(parts.clip.ry) } } : {}),
      ...(parts.layers?.length ? { layers: parts.layers } : {}),
    },
  ];
}

/** A teeth effect as the composition declares it (props.teeth, src/pipeline.ts applyEffects): the mouth comes from
 *  its track at the op's source time (resolveEffects). */
type TeethDecl = Omit<TeethEffect, "mouth"> & { track: string };

/**
 * The colour effects an entry's picture carries, in the order they apply: the measured grade (props.grade), the look
 * (props.look) and teeth whitening (props.teeth). The last two are set in studio.yaml `effects:` (docs/effects.md).
 */
function gradeOf(props: Props): (GradeEffect | LookEffect | TeethDecl)[] {
  const g = props.grade as { gain: [number, number, number]; black: number; scale: number } | undefined;
  const look = props.look as Omit<LookEffect, "type"> | undefined;
  const teeth = props.teeth as Omit<TeethDecl, "type"> | undefined;
  return [
    ...(g ? [{ type: "grade" as const, gain: g.gain, black: g.black, scale: g.scale }] : []),
    ...(look ? [{ type: "look" as const, ...look }] : []),
    ...(teeth && teeth.strength > 0 ? [{ type: "teeth" as const, ...teeth }] : []),
  ];
}

/** Teeth whitening gets this frame's mouth outline in the source's pixels, or is left out (no open mouth then). */
function resolveEffects(
  effects: (Effect | TeethDecl)[],
  srcTimeMs: number,
  info: SourceInfo,
  ctx: EvalContext,
): Effect[] {
  const out: Effect[] = [];
  for (const e of effects) {
    if (e.type !== "teeth" || !("track" in e)) {
      out.push(e);
      continue;
    }
    const track = ctx.mouths?.[e.track];
    const mouth = track && !info.still ? mouthAt(track, srcTimeMs, info.width, info.height) : undefined;
    if (!mouth) continue;
    const { track: _track, ...rest } = e;
    out.push({ ...rest, mouth });
  }
  return out;
}

// --- video (ContinuousVideo.tsx) ---

/** A video segment's box in the frame, the scale on it, and where its picture is held inside it. */
interface VideoLayout {
  box: Rect;
  scale: number;
  /** transform-origin, fractions of the box */
  origin: { x: number; y: number };
  /** object-position, fractions */
  pos: { x: number; y: number };
  /** the slow zoom with depth: the room's plane (docs/parallax.md) */
  depth?: CameraDepth;
}

function splitBox(side: "left" | "right", widthFrac: number, W: number, H: number): Rect {
  const w = widthFrac * W;
  return rect(side === "left" ? 0 : W - w, 0, w, H);
}

/** ContinuousVideo's computeStyles as numbers. */
function videoLayout(props: Props, timeMs: number, seamPunch: number | undefined, W: number, H: number): VideoLayout {
  const layout = props.layout as "full" | VideoSplitLayout;
  const faceBounds = props.faceBounds as FaceBounds | undefined;
  const centre = { x: 0.5, y: 0.5 };

  if (typeof layout === "object") {
    if ("widthFrac" in layout) {
      const pos = faceObjectPosition(
        faceBounds,
        layout.widthFrac,
        faceTargetX(layout.side, layout.widthFrac, layout.coveredFrac),
      );
      return { box: splitBox(layout.side, layout.widthFrac, W, H), scale: 1, origin: centre, pos: parsePosition(pos) };
    }
    const h = layout.heightFrac * H;
    return {
      box: rect(0, layout.side === "top" ? 0 : H - h, W, h),
      scale: 1,
      origin: centre,
      pos: parsePosition(faceObjectPositionStack(faceBounds, layout.heightFrac)),
    };
  }
  const cam = fullFrameCamera(props, timeMs, seamPunch);
  return {
    box: rect(0, 0, W, H),
    scale: cam.scale,
    origin: { x: cam.originX / 100, y: cam.originY / 100 },
    pos: cam.objectPosition ? parsePosition(cam.objectPosition) : centre,
    ...(cam.depth ? { depth: cam.depth } : {}),
  };
}

/** Frames a split ↔ full layout change takes (VideoRun's TRANSITION_FRAMES). */
const LAYOUT_TRANSITION_FRAMES = 15;

/** The layout partway through a split ↔ full change at the start of segment `activeIdx`, or null outside one. */
function layoutTransition(
  segments: Props[],
  timings: SegmentTiming[],
  activeIdx: number,
  n: number,
  fps: number,
  W: number,
  H: number,
): VideoLayout | null {
  if (activeIdx === 0) return null;
  const props = segments[activeIdx];
  const prevLayout = segments[activeIdx - 1].layout as "full" | VideoSplitLayout;
  const currLayout = props.layout as "full" | VideoSplitLayout;
  const framesInto = n - msToFrame(timings[activeIdx].startMs, fps);
  if (framesInto >= LAYOUT_TRANSITION_FRAMES) return null;
  // interpolate(framesInto, [0, 15], [0, 1], { extrapolateRight: "clamp" }): the left is not clamped, and a frame
  // before the segment's start (an incoming switch draws it early) extrapolates below 0, as the component does
  const t = Math.min(1, framesInto / LAYOUT_TRANSITION_FRAMES);
  const faceBounds = props.faceBounds as FaceBounds | undefined;
  const camera = props.camera as CameraDirective | undefined;
  let out: VideoLayout | null = null;

  // Split → full: expand width, interpolate face position and zoom
  if (typeof prevLayout === "object" && "widthFrac" in prevLayout && currLayout === "full") {
    const widthFrac = prevLayout.widthFrac + (1 - prevLayout.widthFrac) * t;
    const covered = (prevLayout.coveredFrac ?? 0) * (1 - t);
    const pos = faceObjectPosition(
      faceBounds,
      Math.min(widthFrac, 0.99),
      faceTargetX(prevLayout.side, widthFrac, covered),
    );
    const cameraZoom = camera?.zoom ?? 1;
    out = {
      box: splitBox(prevLayout.side, widthFrac, W, H),
      scale: 1 + (cameraZoom - 1) * t,
      origin: parsePosition(camera?.origin ?? "center 40%"),
      pos: parsePosition(pos),
    };
  }
  // Full → split: shrink width, interpolate face position and zoom
  if (typeof currLayout === "object" && "widthFrac" in currLayout && prevLayout === "full") {
    const widthFrac = 1 - (1 - currLayout.widthFrac) * t;
    const covered = (currLayout.coveredFrac ?? 0) * t;
    const pos = faceObjectPosition(
      faceBounds,
      Math.min(widthFrac, 0.99),
      faceTargetX(currLayout.side, widthFrac, covered),
    );
    const prevCamera = segments[activeIdx - 1].camera as CameraDirective | undefined;
    const prevZoom = prevCamera?.zoom ?? 1;
    out = {
      box: splitBox(currLayout.side, widthFrac, W, H),
      scale: prevZoom + (1 - prevZoom) * t,
      origin: parsePosition(prevCamera?.origin ?? "center 40%"),
      pos: parsePosition(pos),
    };
  }
  return out;
}

interface RunDraw {
  /** indices into the layer's entries */
  segIndices: number[];
  /** the absolute frame the run's video tag is mounted on, and the source frame it shows there */
  from: number;
  trimBefore: number;
  outgoing?: SwitchPhase;
  incoming?: SwitchPhase;
}

/** VideoRun: one video tag over the run's segments, at absolute frame n. */
function videoRunOp(
  layer: Layer,
  run: RunDraw,
  n: number,
  composition: Composition,
  ctx: EvalContext,
  pushBlur: Effect[],
  smear?: SmearSlot,
): Op[] {
  const fps = ctx.fps ?? FPS;
  const { width: W, height: H } = composition;
  const segments = run.segIndices.map((i) => layer.entries[i].props as Props);
  const timings = run.segIndices.map((i) => ({ startMs: layer.entries[i].startMs, endMs: layer.entries[i].endMs }));
  const timeMs = frameToMs(n, fps);

  let activeIdx = 0;
  for (let i = 0; i < timings.length; i++) if (n >= msToFrame(timings[i].startMs, fps)) activeIdx = i;
  const props = segments[activeIdx];
  const src = props.src as string;
  const srcTimeMs = mediaTimeMs(run.trimBefore, run.from, n, fps);
  if (srcTimeMs === null) return [];

  const lay =
    layoutTransition(segments, timings, activeIdx, n, fps, W, H) ??
    videoLayout(props, timeMs, composition.theme.seamPunch, W, H);
  const info = sourceOf(src, ctx);
  // the picture covers its box and is clipped to it; the box then scales about its origin
  const boxed = clipTo(fit(info.width, info.height, lay.box, "cover", lay.pos), lay.box);
  let placed = boxed;
  if (placed && lay.scale !== 1)
    placed = { crop: placed.crop, dst: scaleAbout(placed.dst, lay.scale, lay.box, lay.origin) };
  // a move with depth: the room's plane, at its own scale (./parallax.ts)
  let room =
    lay.depth && boxed
      ? { crop: boxed.crop, dst: scaleAbout(boxed.dst, lay.depth.bgScale, lay.box, lay.origin) }
      : null;
  let near =
    lay.depth && boxed
      ? { crop: boxed.crop, dst: scaleAbout(boxed.dst, lay.depth.nearScale, lay.box, lay.origin) }
      : null;

  // the switch transitions at the run's ends: a shift by a part of the frame, or a fade
  let opacity = 1;
  let dx = 0;
  let dy = 0;
  // a whip or zoom (./whip.ts): a small shift or a scale about the face, under the layer's smear
  let zoom = 1;
  if (placed && smear) smear.centre ??= faceCentre(props, info, placed) ?? undefined;
  if (run.outgoing && isSmearType(run.outgoing.type)) {
    const m = smearPlace(run.outgoing, n, "outgoing");
    [dx, dy, zoom] = [m.dx * W, m.dy * H, m.scale];
  } else if (run.outgoing) {
    const m = outgoingMotion(run.outgoing, n);
    dx += m.x * W;
    dy += m.y * H;
  }
  if (run.incoming && isSmearType(run.incoming.type)) {
    const m = smearPlace(run.incoming, n, "incoming");
    // before the cut, the incoming shot shows only as far as its source has frames there (cuts=/edits=)
    const early = run.incoming.cutFrame - n;
    opacity = early > 0 && early > (run.incoming.handleFrames ?? Infinity) ? 0 : m.opacity;
    [dx, dy, zoom] = [m.dx * W, m.dy * H, m.scale];
  } else if (run.incoming) {
    const m = incomingMotion(run.incoming, n);
    if (m.opacity !== undefined) opacity = m.opacity;
    // (an incoming style replaces an outgoing transform on the same run: spread order in VideoRun)
    else [dx, dy] = [m.x * W, m.y * H];
  }
  if (placed && zoom !== 1) {
    const c = faceCentre(props, info, placed) ?? { x: W / 2, y: H / 2 };
    placed = { crop: placed.crop, dst: scaleRectAbout(placed.dst, zoom, c) };
  }
  if (placed && (dx || dy)) placed = { crop: placed.crop, dst: translate(placed.dst, dx, dy) };
  if (room && (dx || dy)) room = { crop: room.crop, dst: translate(room.dst, dx, dy) };
  if (near && (dx || dy)) near = { crop: near.crop, dst: translate(near.dst, dx, dy) };

  // A sliding shot is blurred on its own; a push blurs both shots as one layer (pushBlur, from the caller)
  const slide = run.incoming?.type === "slide" ? motionBlurSigmas(switchVelocity(run.incoming, n, W, H)) : null;
  const effects: (Effect | TeethDecl)[] = [
    ...gradeOf(props),
    ...(slide ? [{ type: "blur" as const, ...slide, stage: "layer" as const }] : []),
    ...pushBlur,
  ];
  const made = op(
    {
      z: layer.zIndex,
      layer: layer.name,
      component: "video",
      entry: run.segIndices[activeIdx],
      src,
      srcTimeMs,
      placed,
      opacity,
      effects,
    },
    ctx,
  );
  // mid-switch (moving or fading) the camera is one picture, as before
  if (!room || !lay.depth || made.length !== 1 || dx || dy || opacity < 1) return made;
  // a punch's zoom blur is centred where the camera scales about (the eyes) and clear of blur over the face's height
  const face = props.faceBounds as FaceBounds | undefined;
  return parallaxOps({
    person: made[0],
    room,
    ...(near ? { near } : {}),
    depth: lay.depth,
    zoomBlur: {
      cx: lay.box.x + lay.origin.x * lay.box.w,
      cy: lay.box.y + lay.origin.y * lay.box.h,
      clear: (face ? face.height : FACE_CLEAR) * lay.box.h * lay.scale,
      group: layer.name,
    },
    props,
    sources: ctx.sources,
    mattes: ctx.mattes,
    W,
    H,
  });
}

/** A punch's zoom blur stays off a face this tall (of the frame) when the entry has no face bounds. */
const FACE_CLEAR = 0.2;

/** Where a whip's or zoom's smear is centred this frame: the face of the shot the frame belongs to, filled in as
 *  that shot is placed (a zoom streaks out from the face). */
interface SmearSlot {
  centre?: { x: number; y: number };
}

/** The face's centre in layout px where the picture lands, from the entry's median face (fractions of the source). */
function faceCentre(
  props: Props,
  info: SourceInfo,
  placed: { crop: Rect; dst: Rect },
): { x: number; y: number } | null {
  const fb = props.faceBounds as FaceBounds | undefined;
  if (!fb || !placed.crop.w || !placed.crop.h) return null;
  const sx = (fb.x + fb.width / 2) * info.width;
  const sy = (fb.y + fb.height / 2) * info.height;
  return {
    x: placed.dst.x + ((sx - placed.crop.x) * placed.dst.w) / placed.crop.w,
    y: placed.dst.y + ((sy - placed.crop.y) * placed.dst.h) / placed.crop.h,
  };
}

/** A rect scaled by `s` about a point. */
function scaleRectAbout(r: Rect, s: number, c: { x: number; y: number }): Rect {
  return { x: c.x + (r.x - c.x) * s, y: c.y + (r.y - c.y) * s, w: r.w * s, h: r.h * s };
}

const plans = new WeakMap<Layer, { fps: number; durationMs: number; plan: ReturnType<typeof planSwitches> }>();

/** ContinuousVideo: the layer's runs and the switch transitions between them, at absolute frame n. */
function videoLayerOps(layer: Layer, n: number, composition: Composition, ctx: EvalContext): Op[] {
  const fps = ctx.fps ?? FPS;
  if (n < 0 || n >= compositionFrames(composition.durationMs, fps)) return [];
  let cached = plans.get(layer);
  if (cached?.fps !== fps || cached.durationMs !== composition.durationMs) {
    const segments = layer.entries.map((e) => e.props as Props);
    const timings = layer.entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs }));
    const { durationMs } = composition;
    cached = { fps, durationMs, plan: planSwitches(segments, timings, fps, durationMs) };
    plans.set(layer, cached);
  }
  const { runs, frames, phases } = cached.plan;
  if (runs.length === 0) return [];
  const { width: W, height: H } = composition;

  // Single run: one tag from frame 0 for the whole composition
  if (runs.length === 1) {
    return videoRunOp(
      layer,
      { segIndices: runs[0].segIndices, from: 0, trimBefore: frames[0].srcFrame },
      n,
      composition,
      ctx,
      [],
    );
  }

  const push = phases.find((ph) => ph?.type === "push" && inWindow(ph, n));
  const pushSigmas = push ? motionBlurSigmas(switchVelocity(push, n, W, H)) : null;
  const pushBlur: Effect[] = pushSigmas
    ? [{ type: "blur", ...pushSigmas, stage: "layer", group: `${layer.name}:push` }]
    : [];

  // a whip or zoom in its window: every op of the layer carries one smear, about the face of the shot that owns
  // the frame (the outgoing one up to the cut, then the incoming one)
  const smearPhaseAt = phases.findIndex((ph) => ph && isSmearType(ph.type) && inWindow(ph, n));
  const smearPhase = smearPhaseAt >= 0 ? phases[smearPhaseAt] : undefined;
  const slot: SmearSlot | undefined = smearPhase ? {} : undefined;
  const owner = smearPhase ? (n < smearPhase.cutFrame ? smearPhaseAt - 1 : smearPhaseAt) : -1;

  const ops: Op[] = [];
  const slotFor = (ri: number) => (slot && ri === owner ? slot : undefined);
  runs.forEach((run, ri) => {
    const incoming = phases[ri];
    const outgoing = phases[ri + 1];
    const from = frames[ri].startFrame + (incoming?.halfFrames ?? 0);
    const to = frames[ri].endFrame + (outgoing?.halfFrames ?? 0);
    if (n < from || n >= to) return;
    const trimBefore = frames[ri].srcFrame + (incoming?.halfFrames ?? 0);
    ops.push(
      ...videoRunOp(
        layer,
        { segIndices: run.segIndices, from, trimBefore, outgoing },
        n,
        composition,
        ctx,
        pushBlur,
        slotFor(ri),
      ),
    );
  });
  runs.forEach((run, ri) => {
    const incoming = phases[ri];
    if (!incoming) return;
    const from = incoming.cutFrame - incoming.halfFrames;
    if (n < from || n >= from + 2 * incoming.halfFrames) return;
    const trimBefore = incomingTrim(frames[ri], incoming);
    ops.push(
      ...videoRunOp(
        layer,
        { segIndices: run.segIndices, from, trimBefore, incoming },
        n,
        composition,
        ctx,
        pushBlur,
        slotFor(ri),
      ),
    );
  });
  if (smearPhase && slot) {
    const effect = smearEffect(smearPhase, n, {
      width: W,
      height: H,
      renderScale: composition.renderScale ?? 1,
      group: `${layer.name}:smear`,
      centre: slot.centre,
    });
    // the layer's ops are drawn and smeared as one: each picture-like op carries the same effect, a cut-out over
    // a picture (an occluder: the person over a push with depth's plate) too, so the renderer smears it with the
    // rest and nothing stays sharp. An occluder made later for type behind the person (./occlude.ts) copies it.
    if (effect)
      for (const o of ops)
        if (o.kind === undefined || o.kind === "picture" || o.kind === "occluder") o.effects.push(effect);
  }
  return ops;
}

// --- per-entry components ---

/** The entry's Sequence window: its frame at absolute frame n, or null when it is not mounted. */
function localFrame(entry: LayerEntry, n: number, fps: number): { frame: number; durationInFrames: number } | null {
  const startFrame = msToFrame(entry.startMs, fps);
  const durationInFrames = msToFrame(entry.endMs, fps) - startFrame;
  const frame = n - startFrame;
  return durationInFrames > 0 && frame >= 0 && frame < durationInFrames ? { frame, durationInFrames } : null;
}

interface EntryAt {
  layer: Layer;
  entry: LayerEntry;
  index: number;
  n: number;
  frame: number;
  durationInFrames: number;
  composition: Composition;
  ctx: EvalContext;
}

/** PipLayer.tsx */
function pipOps(at: EntryAt): DrawOp[] {
  const { composition, ctx, frame, durationInFrames } = at;
  const fps = ctx.fps ?? FPS;
  const { width: outW, height: outH, theme } = composition;
  const props = at.entry.props as Props;
  const src = props.src as string;
  const fb = props.faceBounds as FaceBounds | undefined;
  const startMs = (props.startMs as number) ?? 0;
  const atMs = (props.atMs as number | undefined) ?? startMs;
  const pos = (props.pos as string | undefined) ?? "tr";
  const enter = props.enter as PipTransition | undefined;
  const exit = props.exit as PipTransition | undefined;
  const srcTimeMs = mediaTimeMs(exactSrcFrame(startMs, atMs, fps), 0, frame, fps);
  if (srcTimeMs === null) return [];
  const shape = theme.pipShape ?? "wide";
  const nowMs = entryMs(atMs, frame, fps);
  const pipZoom = (theme.pipZoom ?? 1) * seamPunchAt(nowMs, props.seamsMs as number[] | undefined, theme.seamPunch);
  const segs = props.zoomSegments as ZoomSegment[] | undefined;
  const verbZoom = segs?.length ? scaleAt(nowMs, segs) : 1;

  const inRegion = regionId(pos) !== undefined;
  const box: RegionBox | null = inRegion ? regionAt(props, frame, fps) : null;
  if (inRegion && !box) return [];
  const zoomFor = (b: { w: number } | null): number => pipZoomFor(pipZoom, b);
  const zoom = zoomFor(box);
  const { pipW, pipH } = pipSize(box, shape, outW, outH);
  const objectPosition = pipObjectPosition(fb);

  // the box's own motion: entrance and exit, the corner glide, and its speed for the motion blur
  const m = pipMotionAt({
    frame,
    fps,
    durationInFrames,
    enter,
    exit,
    pos,
    moveFrom: props.moveFrom as string | undefined,
    pipW,
    pipH,
    outW,
    outH,
    region: box
      ? { box, prev: regionAt(props, frame - 1, fps) ?? box, next: regionAt(props, frame + 1, fps) ?? box }
      : null,
  });
  const atTop = pos.startsWith("t");
  const atRight = pos.endsWith("r");
  const scale = m.scale;
  // `translate(glide) scale() translateX(slide)`: the slide and the scale never come together, so the shifts add
  const shiftX = m.slideX + (m.glide?.x ?? 0);
  const shiftY = m.glide?.y ?? 0;
  const motionBlur = motionBlurSigmas(m.velocity, m.blur);
  const move = box && pipZoom !== 1 && fb && box.fit !== "frame" ? regionMoveAt(props, frame, fps) : null;

  // the box in the frame. A corner PiP has a 3px border inside its size (box-sizing: border-box): the picture
  // fills what is inside the border
  const BORDER = PIP_BORDER.width;
  const outer: Rect = box
    ? rect(box.x * outW, box.y * outH, pipW, pipH)
    : rect(
        atRight ? outW - PIP_INSET.side * outW - pipW : PIP_INSET.side * outW,
        atTop ? PIP_INSET.top * outH : outH - PIP_INSET.bottom * outH - pipH,
        pipW,
        pipH,
      );
  const inset = box ? 0 : BORDER;
  const container = rect(outer.x + inset, outer.y + inset, outer.w - 2 * inset, outer.h - 2 * inset);
  const outerRadius = box
    ? cornerRadii(typeof box.r === "string" ? box.r : box.r * outW, pipW, pipH)
    : cornerRadii(pipShapeRadius(shape), pipW, pipH);
  let radius = { rx: Math.max(0, outerRadius.rx - inset), ry: Math.max(0, outerRadius.ry - inset) };

  // the picture's element, relative to the container, and how the picture is held in it
  let element: Rect;
  let held = { x: 0.5, y: 0.5 };
  const cw = container.w;
  const ch = container.h;
  if (box?.fit === "frame") element = rect(-box.x * outW, -box.y * outH, outW, outH);
  else if ((zoom === 1 && !move) || !fb) {
    element = rect(0, 0, cw, ch);
    held = parsePosition(objectPosition);
  } else {
    const c = move
      ? movingCrop(pipW, pipH, zoomFor(move.from), zoomFor(move.to), fb, move, outW, outH)
      : zoomedCrop(pipW, pipH, zoom, fb);
    element = rect(c.left, c.top, c.width, c.height);
  }
  const info = sourceOf(src, ctx);
  let placed = clipTo(fit(info.width, info.height, element, "cover", held), element);
  const effects: (Effect | TeethDecl)[] = [...gradeOf(props)];
  // the slide's blur on the picture, scaled up a little so the blurred edge doesn't show what's behind; the
  // script's zoom verbs push in on the face
  if (placed && (box?.b || verbZoom !== 1)) {
    const k = verbZoom * (box?.b ? regionBlur(box.b, outW, pipW, pipH).scale : 1);
    const origin = fb && box?.fit !== "frame" ? parsePosition(objectPosition) : { x: 0.5, y: 0.4 };
    placed = { crop: placed.crop, dst: scaleAbout(placed.dst, k, element, origin) };
    if (box?.b)
      effects.push({ type: "blur", sigmaX: r3(box.b * outW * k), sigmaY: r3(box.b * outW * k), stage: "content" });
  }
  if (placed) placed = clipTo(placed, rect(0, 0, cw, ch));
  if (placed) placed = { crop: placed.crop, dst: translate(placed.dst, container.x, container.y) };
  // the box's motion carries the picture, its corners and its border with it
  if (placed && scale !== 1) {
    placed = { crop: placed.crop, dst: scaleAbout(placed.dst, scale, outer, m.origin) };
    radius = { rx: radius.rx * scale, ry: radius.ry * scale };
  }
  if (placed && (shiftX || shiftY)) placed = { crop: placed.crop, dst: translate(placed.dst, shiftX, shiftY) };
  if (motionBlur) effects.push({ type: "blur", ...motionBlur, stage: "layer" });
  // The corners are the box's. When the picture does not fill the box (fit=frame: a window on the full-frame
  // video, whose box can be larger than the frame it shows) they are a clip of their own, not dst's corners.
  let boxNow = container;
  if (scale !== 1) boxNow = scaleAbout(boxNow, scale, outer, m.origin);
  if (shiftX || shiftY) boxNow = translate(boxNow, shiftX, shiftY);
  const near = (p: number, q: number): boolean => Math.abs(p - q) < 1e-6;
  const fills =
    !placed ||
    (near(placed.dst.x, boxNow.x) &&
      near(placed.dst.y, boxNow.y) &&
      near(placed.dst.w, boxNow.w) &&
      near(placed.dst.h, boxNow.h));
  const boxClip = !fills && (radius.rx > 0 || radius.ry > 0) ? { ...boxNow, rx: radius.rx, ry: radius.ry } : undefined;

  return op(
    {
      z: at.layer.zIndex,
      layer: at.layer.name,
      component: "pip",
      entry: at.index,
      src,
      srcTimeMs,
      placed,
      radius: boxClip ? { rx: 0, ry: 0 } : radius,
      ...(boxClip ? { clip: boxClip } : {}),
      opacity: (box ? box.o : 1) * (m.opacity ?? 1),
      effects,
      ...(box
        ? {}
        : {
            border: { width: BORDER * scale, color: PIP_BORDER.color },
            shadow: {
              dx: PIP_SHADOW.dx * scale,
              dy: PIP_SHADOW.dy * scale,
              blur: PIP_SHADOW.blur * scale,
              color: PIP_SHADOW.color,
            },
          }),
    },
    ctx,
  );
}

/** DeckOver (ComponentRegistry.tsx): the deck's over pass, full frame, with alpha. */
function deckOverOps(at: EntryAt): DrawOp[] {
  const { composition, ctx, frame } = at;
  const fps = ctx.fps ?? FPS;
  const props = at.entry.props as Props;
  const ms = (frame / fps) * 1000;
  const durMs = props.durMs as number;
  const fadeIn = (props.fadeInMs as number) || 0;
  const fadeOut = (props.fadeOutMs as number) || 0;
  const opacity = Math.min(fadeIn ? Math.min(1, ms / fadeIn) : 1, fadeOut ? Math.min(1, (durMs - ms) / fadeOut) : 1);
  const src = props.src as string;
  const srcTimeMs = mediaTimeMs(Math.round(((props.fromMs as number) / 1000) * fps), 0, frame, fps);
  if (srcTimeMs === null) return [];
  const info = sourceOf(src, ctx);
  const frameBox = rect(0, 0, composition.width, composition.height);
  // no objectFit given: @remotion/media's <Video> contains
  const placed = fit(info.width, info.height, frameBox, "contain");
  return op(
    {
      z: at.layer.zIndex,
      layer: at.layer.name,
      component: "deck-over",
      entry: at.index,
      src,
      srcTimeMs,
      placed,
      opacity: Math.max(0, opacity),
    },
    ctx,
  );
}

const PIP_SIZE = 0.35;
const PIP_MARGIN = 20;

/** ComponentRegistry's positionStyles as rects. */
export function positionBox(pos: string, W: number, H: number): Rect {
  switch (pos) {
    case "center":
      return rect(0.05 * W, 0.15 * H, 0.9 * W, 0.7 * H);
    case "top":
      return rect(0, 0, W, 0.5 * H);
    case "bottom":
      return rect(0, 0.5 * H, W, 0.5 * H);
    case "right":
      return rect(W - 0.05 * W - 0.42 * W, 0.15 * H, 0.42 * W, 0.7 * H);
    case "left":
      return rect(0.05 * W, 0.15 * H, 0.42 * W, 0.7 * H);
    case "pip-tl":
      return rect(PIP_MARGIN, PIP_MARGIN, PIP_SIZE * W, PIP_SIZE * H);
    case "pip-tr":
      return rect(W - PIP_MARGIN - PIP_SIZE * W, PIP_MARGIN, PIP_SIZE * W, PIP_SIZE * H);
    case "pip-bl":
      return rect(PIP_MARGIN, H - PIP_MARGIN - PIP_SIZE * H, PIP_SIZE * W, PIP_SIZE * H);
    case "pip-br":
      return rect(W - PIP_MARGIN - PIP_SIZE * W, H - PIP_MARGIN - PIP_SIZE * H, PIP_SIZE * W, PIP_SIZE * H);
    case "full":
    case "contain":
    default:
      return rect(0, 0, W, H);
  }
}

/** The `overlay` component: a clip with alpha, contained in its position's box, from its start. */
function overlayOps(at: EntryAt): DrawOp[] {
  const { composition, ctx, frame } = at;
  const fps = ctx.fps ?? FPS;
  const props = at.entry.props as Props;
  const src = props.src as string;
  const info = sourceOf(src, ctx);
  const box = positionBox((props.pos as string) ?? "center", composition.width, composition.height);
  return op(
    {
      z: at.layer.zIndex,
      layer: at.layer.name,
      component: "overlay",
      entry: at.index,
      src,
      srcTimeMs: (frame / fps) * 1000,
      placed: fit(info.width, info.height, box, "contain"),
      effects: gradeOf(props),
    },
    ctx,
  );
}

/** Shot (ComponentRegistry.tsx): a clip in a position or a deck region, on its own clock. */
function shotOps(at: EntryAt): DrawOp[] {
  const { composition, ctx, frame } = at;
  const fps = ctx.fps ?? FPS;
  const { width: W, height: H } = composition;
  const props = at.entry.props as Props;
  const src = props.src as string;
  const pos = (props.pos as string) ?? "full";
  const inRegion = regionId(props.pos) !== undefined;
  const box = inRegion ? regionAt(props, frame, fps) : null;
  if (inRegion && !box) return [];
  const container = box ? rect(box.x * W, box.y * H, box.w * W, box.h * H) : positionBox(pos, W, H);
  let radius = box
    ? cornerRadii(typeof box.r === "string" ? box.r : box.r * W, container.w, container.h)
    : pos !== "full"
      ? cornerRadii(12, container.w, container.h)
      : { rx: 0, ry: 0 };

  // the clip's clock
  const clock = shotClock(props, frame, fps);
  const { msIn, srcMs } = clock;
  let srcTimeMs: number | null;
  if (clock.mode === "trim") srcTimeMs = mediaTimeMs(clock.trimBefore, 0, frame, fps);
  else if (clock.mode === "freeze") {
    // <Freeze frame>: the video inside sees that frame of its Sequence. Remotion clamps the timeline to the
    // composition's last frame, so a freeze frame that would land past it (a shot late in the video held on a
    // frame far into its clip) shows the frame that reaches the end instead.
    const startFrame = msToFrame(at.entry.startMs, fps);
    const lastFrame = Math.max(0, compositionFrames(composition.durationMs, fps) - 1);
    const frozen = Math.max(0, Math.min(clock.freezeFrame!, lastFrame - startFrame));
    srcTimeMs = (frozen / fps) * 1000;
  } else srcTimeMs = msIn;
  if (srcTimeMs === null) return [];

  // the element inside the container: all of it, or (zoom=auto) laid out at its zoomed size
  const zoomKeys = props.zoomKeys as ZoomKeyframe[] | undefined;
  const view = zoomKeys?.length ? viewAt(zoomKeys, (srcMs + ((props.zoomOffsetMs as number) ?? 0)) / 1000, fps) : null;
  const cw = container.w;
  const ch = container.h;
  const element = view
    ? rect((-view.x0 / view.w) * cw, (-view.y0 / view.w) * ch, cw / view.w, ch / view.w)
    : rect(0, 0, cw, ch);
  const info = sourceOf(src, ctx);
  let placed = clipTo(fit(info.width, info.height, element, "cover", parsePosition(shotFocus(props, msIn))), element);

  // the inner div's scale: the crossfade's settle, then the push-in on the clip's clock
  const fade = shotFade(props, msIn);
  const fe = fade.opacity;
  const k = (fade.settle ?? 1) * (shotZoomScale(props, srcMs) ?? 1);
  const whole = rect(0, 0, cw, ch);
  if (placed && k !== 1) {
    placed = {
      crop: placed.crop,
      dst: scaleAbout(placed.dst, k, whole, parsePosition(props.origin as string | undefined)),
    };
  }
  if (placed) placed = clipTo(placed, whole);
  if (placed) placed = { crop: placed.crop, dst: translate(placed.dst, container.x, container.y) };

  // in=slide: this shot pushes in from the right; the one before it is pushed off to the left
  const slideX = shotSlideX(props, msIn);
  if (placed && slideX) placed = { crop: placed.crop, dst: translate(placed.dst, (slideX / 100) * cw, 0) };
  // the rounded corners are on the picture inside the container (borderRadius on the video's style), and the
  // container clips square: after a zoom or view the corners are outside it
  if (view || k !== 1) radius = box ? radius : { rx: 0, ry: 0 };

  return op(
    {
      z: at.layer.zIndex,
      layer: at.layer.name,
      component: "shot",
      entry: at.index,
      src,
      srcTimeMs,
      placed,
      radius,
      opacity: fe * (box?.o ?? 1),
      effects: gradeOf(props),
      blend: box?.m,
      ...(pos !== "full" && !inRegion ? { shadow: { dx: 0, dy: 4, blur: 24, color: "rgba(0,0,0,0.4)" } } : {}),
    },
    ctx,
  );
}

/** CaptionPhrase.tsx: one caption op per page that is up this frame (the text layout is the renderer's). */
function captionOps(at: EntryAt): CaptionOp[] {
  const { composition, ctx, frame } = at;
  const fps = ctx.fps ?? FPS;
  const { width, height, theme } = composition;
  const p = at.entry.props as unknown as CaptionProps;
  const styleName = p.style ?? "tiktok";
  const config = CAPTION_STYLES[styleName];
  if (!config || !p.pages?.length) return [];
  const phraseStartMs = p.pages[0].startMs;
  const phraseTimeMs = frameToMs(frame, fps) + phraseStartMs;
  const region = p.regionKeys ? { regionKeys: p.regionKeys, regionFromMs: p.regionFromMs } : undefined;
  const colors = captionColors(styleName, p.plate, theme.accent);
  const plated = colors.plateBackground !== undefined;

  // keywords (`*star*`, keywords=) wear the accent from the moment their page shows; where captions have any and
  // the spoken word's highlight is that same accent, the other words leave it off so the accent means the keyword
  const keywordOf = (t: Token) => isKeyword(t, p.keywords);
  const quiet = colors.active === colors.accent && p.pages.some((pg) => pg.tokens.some(keywordOf));

  const ops: CaptionOp[] = [];
  p.pages.forEach((page, pageIdx) => {
    const win = captionPageWindow(p.pages, pageIdx, phraseStartMs, fps);
    if (frame < win.startFrame || frame > win.endFrame) return;
    const box = captionRegion(region ? regionAt(region, captionRegionFrame(frame, win, fps), fps) : null);
    const placement = captionPlacement({ config, width, height, box, y: p.y, size: p.size, widthPct: p.width });
    const entrance = captionEntrance(config.entrance, frame - win.startFrame, fps);
    if (entrance.opacity <= 0) return;
    const tokens: CaptionToken[] = [];

    for (const token of page.tokens) {
      const text = token.displayText ?? token.text;
      if (text === "") continue;
      const state = tokenState(token, phraseTimeMs);
      if (keywordOf(token)) {
        const framesIn = Math.floor(((phraseTimeMs - token.startMs) / 1000) * fps);
        const scale = p.pop === false ? 1 : keywordScale(framesIn, state === "active");
        tokens.push({
          text,
          color: colors.accent,
          state,
          startMs: token.startMs,
          endMs: token.endMs,
          keyword: true,
          ...(scale !== 1 ? { scale: r6(scale) } : {}),
          ...(token.code ? { code: true } : {}),
          ...(token.badge ? { badge: token.badge } : {}),
        });
        continue;
      }
      tokens.push({
        text,
        color: state === "active" && !quiet ? colors.active : colors.base,
        state,
        startMs: token.startMs,
        endMs: token.endMs,
        ...(token.emphasis ? { emphasis: true } : {}),
        ...(token.emphasis && state === "active" ? { scale: EMPHASIS_SCALE } : {}),
        ...(token.emphasis ? { underline: { color: colors.active, shown: state !== "upcoming" } } : {}),
        ...(token.code ? { code: true } : {}),
        ...(token.badge ? { badge: token.badge } : {}),
      });
    }
    const next = p.pages[pageIdx + 1];
    ops.push({
      kind: "caption",
      z: at.layer.zIndex,
      layer: at.layer.name,
      component: "caption",
      entry: at.index,
      page: pageIdx,
      box: roundRect(placement.box),
      maxWidth: r3(placement.maxWidth),
      maxFontSize: r3(placement.maxFontSize),
      longestWord: page.longestWordText,
      // CaptionPhrase sets its type in the bundled Montserrat whatever the theme's font is
      fontFamily: "Montserrat",
      fontWeight: config.fontWeight,
      fontFile: CAPTION_FONT_FILES[config.fontWeight],
      fitFontWeight: CAPTION_FIT_WEIGHT,
      fitFontFile: CAPTION_FONT_FILES[CAPTION_FIT_WEIGHT],
      codeFontFamily: CAPTION_CODE_FONT,
      lineHeight: config.lineHeight,
      ...(config.strokeRatio && !plated ? { strokeRatio: config.strokeRatio } : {}),
      ...(config.textShadow && !plated ? { textShadow: parseTextShadow(config.textShadow) } : {}),
      ...(plated ? { plate: { color: colors.plateBackground! } } : {}),
      opacity: r3(entrance.opacity),
      scale: r6(entrance.scale),
      translateY: r3(entrance.translateY),
      entrance: config.entrance,
      pageFrame: frame - win.startFrame,
      tMs: r3(phraseTimeMs),
      pageStartMs: page.startMs,
      pageEndMs: next ? next.startMs : page.endMs,
      baseColor: colors.base,
      activeColor: colors.active,
      transitionMs: Math.round(parseFloat(config.transitionSpeed) * 1000),
      tokens,
    });
  });
  return ops;
}

/** ImageStack.tsx (`stack`): a backdrop and a pile of cards, each a fill with a border and shadow and its picture
 *  contained in it, turned about its centre; the whole stack and each card fade as layers. */
function stackOps(at: EntryAt): Op[] {
  const { composition, ctx, frame } = at;
  const fps = ctx.fps ?? FPS;
  const { width: W, height: H, theme } = composition;
  const props = at.entry.props as Props;
  const images = (props.images as string[] | undefined) ?? [];
  const durationMs = (props.durationMs as number | undefined) ?? 5000;
  const whole = Math.min(1, stackOpacity(frame, durationMs, fps));
  if (whole <= 0) return [];
  const base = { z: at.layer.zIndex, layer: at.layer.name, component: "stack", entry: at.index };
  const stack: OpLayer = { id: `${at.layer.name}:${at.index}:stack`, opacity: r6(whole) };
  const ops: Op[] = [];
  const background = stackBackground(props.bg as string | undefined, theme.panelBg);
  if (background) {
    const fill: FillOp = {
      kind: "fill",
      ...base,
      dst: rect(0, 0, W, H),
      cornerRadius: { rx: 0, ry: 0 },
      color: background,
      opacity: 1,
      layers: [stack],
    };
    ops.push(fill);
  }
  const { cardW, cardH } = stackCardSize(W, H);
  const cards = stackCards(images.length);
  images.forEach((src, i) => {
    const c = stackCardAt(i, cards[i], images.length, frame, durationMs, fps);
    if (!c) return;
    const opacity = Math.min(1, c.entrance);
    if (opacity <= 0) return;
    // the card: centred in the frame, then translate(x, y) rotate() scale() about its own centre
    const cx = W / 2 + c.x;
    const cy = H / 2 + c.y;
    const bw = STACK_CARD.border * c.scale;
    const outer = rect(cx - (cardW * c.scale) / 2, cy - (cardH * c.scale) / 2, cardW * c.scale, cardH * c.scale);
    const inner = rect(outer.x + bw, outer.y + bw, outer.w - 2 * bw, outer.h - 2 * bw);
    const radius = STACK_CARD.radius * c.scale;
    const innerRadius = Math.max(0, radius - bw);
    const layers = [stack, { id: `${at.layer.name}:${at.index}:card${i}`, opacity: r6(opacity) }];
    // the card's fill reaches under its translucent border (background-clip: border-box): the border box in the
    // card's colour, casting the shadow, then the padding box with the border ring around it
    const under: FillOp = {
      kind: "fill",
      ...base,
      dst: roundRect(outer),
      cornerRadius: { rx: r3(radius), ry: r3(radius) },
      color: STACK_CARD.background,
      opacity: 1,
      rotation: r3(c.rotate),
      shadow: {
        dx: 0,
        dy: r3(STACK_CARD.shadowDy * c.scale),
        blur: r3(STACK_CARD.shadowBlur * c.scale),
        color: `rgba(0, 0, 0, ${r3(c.shadowAlpha)})`,
      },
      layers,
    };
    const ring: FillOp = {
      kind: "fill",
      ...base,
      dst: roundRect(inner),
      cornerRadius: { rx: r3(innerRadius), ry: r3(innerRadius) },
      color: STACK_CARD.background,
      opacity: 1,
      rotation: r3(c.rotate),
      border: { width: r3(bw), color: STACK_CARD.borderColor },
      layers,
    };
    ops.push(under, ring);
    const info = sourceOf(src, ctx);
    ops.push(
      ...op(
        {
          ...base,
          src,
          srcTimeMs: 0,
          placed: fit(info.width, info.height, inner, "contain"),
          rotation: c.rotate,
          clip: { ...inner, rx: innerRadius, ry: innerRadius },
          layers,
        },
        ctx,
      ),
    );
  });
  return ops;
}

const ENTRY_OPS: Record<string, (at: EntryAt) => Op[]> = {
  pip: pipOps,
  "deck-over": deckOverOps,
  overlay: overlayOps,
  shot: shotOps,
  caption: captionOps,
  stack: stackOps,
};

// --- the frame ---

/** The draw list for output frame `frame` (0-based). */
export function evaluateFrame(composition: Composition, frame: number, ctx: EvalContext): DrawList {
  return frameOps(composition, frame, ctx, true);
}

/** The pictures on screen at output frame `frame`, the laid-out components (laidOut) left out (./type-matte.ts
 *  reads the matte under a block through them). */
export function picturesAtFrame(composition: Composition, frame: number, ctx: EvalContext): DrawOp[] {
  return frameOps(composition, frame, ctx, false).ops.filter((o): o is DrawOp => isPicture(o) && !o.decodeOnly);
}

/** The frame's ops; `withType` false leaves editorial type out (what its layout reads the pictures from). */
function frameOps(composition: Composition, frame: number, ctx: EvalContext, withType: boolean): DrawList {
  const fps = ctx.fps ?? FPS;
  let ops: Op[] = [];
  // a photo card that covers the whole frame hides what was drawn before it (./photo-card.ts cardCovers)
  let coveredBelow = 0;
  // CompositionRenderer: layers in zIndex order (a stable sort), entries in order within each
  const layers = [...composition.layers].sort((a, b) => a.zIndex - b.zIndex);
  for (const layer of layers) {
    if (layer.continuous) {
      if (layer.entries[0]?.component === "video") ops.push(...videoLayerOps(layer, frame, composition, ctx));
      continue;
    }
    layer.entries.forEach((entry, index) => {
      if (laidOut(entry.component)) {
        // editorial type (./type.ts), image collages (./collage.ts), screenshot cards (./callout-card.ts), stat
        // counters, title cards and lower thirds (./titles.ts) and charts (./chart.ts): laid out once per block around
        // the face the pictures under it show (so left out of those pictures); marks (./callout-mark.ts) draw on a
        // card or the frame
        if (!withType || !localFrame(entry, frame, fps)) return;
        const tctx = {
          width: composition.width,
          height: composition.height,
          fps,
          sources: ctx.sources,
          accent: composition.theme.accent,
          picturesAt: (n: number) => picturesAtFrame(composition, n, ctx),
        };
        const where = { z: layer.zIndex, layer: layer.name, entry: index };
        const tMs = frameToMs(frame, fps);
        if (entry.component === "type") ops.push(...typeOps(entry, where, tMs, tctx));
        else if (entry.component === "collage") ops.push(...collageOps(entry, where, tMs, tctx));
        else if (entry.component === "screenshot")
          ops.push(...cardOps(entry as unknown as CardEntry, where, tMs, tctx));
        else if (entry.component === "mark")
          ops.push(
            ...markOps(entry as { startMs: number; endMs: number; props: Record<string, unknown> }, where, tMs, tctx),
          );
        else if (entry.component === "chart") ops.push(...chartOps(entry, where, tMs, tctx));
        else ops.push(...titleOps(entry, where, tMs, tctx));
        return;
      }
      if (entry.component === "photo-card") {
        // a photo cut into layers with lines between them, under one camera (./photo-card.ts)
        if (!localFrame(entry, frame, fps)) return;
        const cctx = { width: composition.width, height: composition.height, fps, sources: ctx.sources };
        const tMs = frameToMs(frame, fps);
        if (cardCovers(entry, tMs, cctx)) coveredBelow = ops.length;
        ops.push(...photoCardOps(entry, { z: layer.zIndex, layer: layer.name, entry: index }, tMs, cctx));
        return;
      }
      const fn = ENTRY_OPS[entry.component];
      if (!fn) return;
      const local = localFrame(entry, frame, fps);
      if (!local) return;
      const made = fn({ layer, entry, index, n: frame, ...local, composition, ctx });
      // `behind: [person]` on the entry (docs/layers.md): an occluder follows its ops (./occlude.ts). An op that
      // says for itself (a text block's lines: some in front, some behind) keeps its own.
      const behind = (entry.props as Props).behind as string[] | undefined;
      ops.push(
        ...(behind?.length
          ? made.map((o) => (o.kind !== "occluder" && o.behind !== undefined ? o : { ...o, behind }))
          : made),
      );
    });
  }
  // what the card covers is not drawn. A recording under it is still decoded (decodeOnly), so it is ready when the
  // card leaves: a camera file's keyframes are seconds apart, and decoding the hold's frames then, all at once,
  // stalls the render longer than decoding them alongside the card. The sound is a track of its own, untouched.
  if (coveredBelow > 0)
    ops = [
      ...ops
        .slice(0, coveredBelow)
        .filter((o): o is DrawOp => isPicture(o) && !o.still)
        .map((o) => ({ ...o, decodeOnly: true })),
      ...ops.slice(coveredBelow),
    ];
  // a deck hole drawn as a cut-out: the camera there is its person over the slide (./cutout.ts)
  const occluded = insertOccluders(ops, composition, ctx);
  return { frame, tMs: r3(frameToMs(frame, fps)), ops: cutHoles(occluded, composition, frame, fps, ctx) };
}

/** The draw list for the output frame at composition time `tMs` (the frame nearest it). */
export function evaluate(composition: Composition, tMs: number, ctx: EvalContext): DrawList {
  return evaluateFrame(composition, msToFrame(tMs, ctx.fps ?? FPS), ctx);
}

/** The composition's sounds (AudioEntry in ComponentRegistry.tsx): once per composition, not per frame. */
export function audioTracks(composition: Composition, fps = FPS): AudioTrack[] {
  const out: AudioTrack[] = [];
  for (const layer of composition.layers) {
    for (const entry of layer.entries) {
      if (entry.component !== "audio") continue;
      const p = entry.props as { src: string; sourceStartMs?: number; volume?: number; channels?: number };
      const startFrame = msToFrame(entry.startMs, fps);
      const endFrame = msToFrame(entry.endMs, fps);
      if (endFrame <= startFrame) continue;
      const trimBefore = p.sourceStartMs != null ? Math.round((p.sourceStartMs / 1000) * fps) : undefined;
      // a sound planned to start before its file does starts those frames later (leadIn)
      const lead = leadIn(trimBefore);
      out.push({
        layer: layer.name,
        src: p.src,
        startMs: r3(frameToMs(startFrame + lead.from, fps)),
        endMs: r3(frameToMs(endFrame, fps)),
        srcStartMs: r3(frameToMs(lead.trimBefore ?? 0, fps)),
        gain: (p.volume ?? 1) * (p.channels === 1 ? Math.SQRT1_2 : 1),
        ...(p.channels ? { channels: p.channels } : {}),
      });
    }
  }
  return out;
}

/** Every file the composition's drawable entries and sounds name: `video` holds everything that is drawn (clips,
 *  and the stills in `stills`: an image stack's pictures, a caption's badges). */
export function sourcesIn(composition: Composition): { video: string[]; audio: string[]; stills: string[] } {
  const video = new Set<string>();
  const audio = new Set<string>();
  const stills = new Set<string>();
  for (const layer of composition.layers) {
    for (const entry of layer.entries) {
      const props = entry.props as Props;
      if (entry.component === "stack") {
        for (const img of (props.images as string[] | undefined) ?? []) stills.add(img);
        continue;
      }
      if (entry.component === "collage") {
        for (const img of (props.images as { src: string }[] | undefined) ?? []) stills.add(img.src);
        continue;
      }
      if (entry.component === "caption") {
        for (const page of (props as unknown as CaptionProps).pages ?? [])
          for (const token of page.tokens) if (token.badge) stills.add(token.badge);
        continue;
      }
      // a move with depth draws the recording's clean plate (./parallax.ts)
      const plate = props.plate as { src?: string; near?: { src?: string; mask?: string } } | undefined;
      for (const s of [plate?.src, plate?.near?.src, plate?.near?.mask]) if (typeof s === "string") stills.add(s);
      const src = props.src;
      if (typeof src !== "string") continue;
      if (entry.component === "audio") audio.add(src);
      else if (SUPPORTED.has(entry.component)) video.add(src);
    }
  }
  return { video: [...video, ...stills], audio: [...audio], stills: [...stills] };
}

/** What is constant over the composition (the JSONL dump's first line). */
export function drawListHeader(composition: Composition, sources: Sources, fps = FPS): DrawListHeader {
  const unsupported: Record<string, number> = {};
  for (const layer of composition.layers) {
    for (const entry of layer.entries) {
      if (!SUPPORTED.has(entry.component)) unsupported[entry.component] = (unsupported[entry.component] ?? 0) + 1;
    }
  }
  return {
    version: 1,
    width: composition.width,
    height: composition.height,
    fps,
    renderScale: composition.renderScale ?? 1,
    durationMs: composition.durationMs,
    background: composition.theme.bg,
    sources,
    audio: audioTracks(composition, fps),
    unsupported,
    ...drawListFonts(composition),
  };
}

// `ramp` is re-exported for callers that build their own easings on the same numbers.
export { ramp };
