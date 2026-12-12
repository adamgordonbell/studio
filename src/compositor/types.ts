// The draw list: what one output frame is made of, as a flat, backend-neutral list of textured rounded rects.
// evaluate() (./evaluate.ts) produces it from a composition; a compositor (Skia, wgpu, ffmpeg + PIL) only has to
// decode the named source frames and draw the ops in order. Nothing here knows about React, CSS or Remotion.
//
// Units: every length is in layout pixels of the composition (composition.width × composition.height). A 4K render
// of a 1080 layout (composition.renderScale = 2) multiplies dst, radii, sigmas and widths by renderScale; crop is
// in pixels of the source file and does not change.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What evaluate() must know about each source file to state crops in its pixels and name its frames. */
export interface SourceInfo {
  width: number;
  height: number;
  /** frames per second (constant frame rate is assumed for `srcFrame`) */
  fps: number;
  /** number of frames, when known: source frames past the end hold the last one */
  frames?: number;
  /** the file carries alpha (VP9 webm with alpha_mode=1): decode it with an alpha-aware decoder (libvpx-vp9) */
  alpha?: boolean;
}
export type Sources = Record<string, SourceInfo>;

/** The recording's colour grade: per 8-bit channel, out = (in × gain[c] − black) × scale + 6, clipped to 0..255,
 *  on the gamma-encoded RGB values (the same line as renderer/grade.tsx's SVG filter, see gradeChannels). */
export interface GradeEffect {
  type: "grade";
  gain: [number, number, number];
  black: number;
  scale: number;
}

/** A Gaussian blur, sigmas in layout px, on gamma-encoded premultiplied RGBA.
 *  stage "content": on the picture before it is clipped to dst (a slide's blur on its video: crisp box edge).
 *  stage "layer": on the finished layer (picture cropped, clipped to the rounded rect, border drawn) before
 *  opacity: motion blur, which softens the box's edges too. Transparent outside the layer. */
export interface BlurEffect {
  type: "blur";
  sigmaX: number;
  sigmaY: number;
  stage: "content" | "layer";
  /** ops whose blur carries the same group are blurred as one layer (a push switch: both shots together) */
  group?: string;
}

export type Effect = GradeEffect | BlurEffect;

export interface DrawOp {
  /** paint order: ops are sorted ascending by z, ties in list order (the list is already sorted) */
  z: number;
  /** where it came from: the composition layer, its component, and the entry's index in the layer */
  layer: string;
  component: string;
  entry: number;
  /** the source file, as the composition names it (relative to the project / public dir) */
  src: string;
  /** media time of the picture to show, ms from the file's start (exact, not rounded to a source frame) */
  srcTimeMs: number;
  /** the source frame to show (0-based, CFR): the last one whose presentation time is at or before srcTimeMs + 1 ms
   *  (Remotion picks a millisecond late: FRAME_PICK_LEAD_MS in evaluate.ts), clamped to the file */
  srcFrame: number;
  /** the source has alpha and must be composited with it (straight alpha in the file) */
  alpha: boolean;
  /** the part of the source frame that is drawn, in source pixels (fractional; sample bilinearly) */
  crop: Rect;
  /** where the crop lands, in layout px. May reach outside the frame: clip to it. */
  dst: Rect;
  /** dst's corner radii (elliptical: rx along x, ry along y), layout px. 0 = square. */
  cornerRadius: { rx: number; ry: number };
  /** 0..1, applied to the finished layer (after effects, border and clip) */
  opacity: number;
  /** in order: grade on the picture, blur (see BlurEffect.stage) */
  effects: Effect[];
  /** CSS mix-blend-mode when not normal (a deck region with blend: screen) */
  blend?: string;
  /** a border drawn inside dst's edge, following its corners (the corner PiP's 3px white 15%) */
  border?: { width: number; color: string };
  /** a drop shadow under the layer: offset, Gaussian blur radius (CSS box-shadow blur; sigma = blur / 2), colour */
  shadow?: { dx: number; dy: number; blur: number; color: string };
}

export interface DrawList {
  frame: number;
  /** the frame's composition time, ms */
  tMs: number;
  ops: DrawOp[];
}

/** A sound on the composition's timeline. Not per frame: mix each track once for the whole render. */
export interface AudioTrack {
  layer: string;
  src: string;
  /** when it starts and stops on the composition clock (ms, on output-frame boundaries as Remotion plays it) */
  startMs: number;
  endMs: number;
  /** the file's time at startMs */
  srcStartMs: number;
  /** linear gain, the mono −3 dB already in it (a mono file goes to both channels at 1/√2) */
  gain: number;
  channels?: number;
}

/** What is constant over the composition: the first line of the JSONL dump. */
export interface DrawListHeader {
  version: 1;
  width: number;
  height: number;
  fps: number;
  /** output px per layout px (composition.renderScale; 2 for `OUTPUT 4k`) */
  renderScale: number;
  durationMs: number;
  /** the frame's fill under every op (composition.theme.bg) */
  background: string;
  sources: Sources;
  audio: AudioTrack[];
  /** components the composition uses that evaluate() does not draw (caption, mask, the React overlays) */
  unsupported: Record<string, number>;
}
