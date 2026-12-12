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

/** A picture: a frame of a source file (or a still image) in a rounded rect. The op evaluate() has always made;
 *  `kind` is absent on it, so a reader treats an op with no `kind` as a picture. */
export interface DrawOp {
  kind?: "picture";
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
  /** degrees clockwise about dst's centre, applied to the finished layer (border and shadow turn with it) */
  rotation?: number;
  /** `src` is a still image (png, jpeg): srcFrame and srcTimeMs are 0 */
  still?: boolean;
}

/** A flat colour in a rounded rect (a panel's background, the card behind a contained picture). */
export interface FillOp {
  kind: "fill";
  z: number;
  layer: string;
  component: string;
  entry: number;
  dst: Rect;
  cornerRadius: { rx: number; ry: number };
  /** any CSS colour: #rgb, #rrggbb, rgb(), rgba() */
  color: string;
  opacity: number;
  rotation?: number;
  border?: { width: number; color: string };
  shadow?: { dx: number; dy: number; blur: number; color: string };
}

/**
 * One caption page as CaptionPhrase.tsx shows it this frame: everything but the text layout, which needs the font
 * (the renderer measures, wraps and draws). All lengths are layout px; em-relative sizes are stated as ratios of
 * the font size the renderer settles on:
 *
 *   fontSize = min(maxFontSize, the size at which `longestWord` is exactly `maxWidth` wide)    (fitText)
 *
 * The text is centred in `box` both ways, wrapped at `maxWidth`, lines centred, tokens joined by one space.
 * Colours are resolved (the theme's accent, the plate's flips); a CSS transition is shown finished.
 */
export interface CaptionOp {
  kind: "caption";
  z: number;
  layer: string;
  component: string;
  entry: number;
  /** the page's index in the entry: a page's layout is the same on every frame it shows */
  page: number;
  /** the box the text block is centred in (the 300 px flex box) */
  box: Rect;
  maxWidth: number;
  maxFontSize: number;
  longestWord: string;
  /** the bundled family (src/renderer/fonts): "Montserrat" */
  fontFamily: string;
  fontWeight: number;
  /** line height as a multiple of the font size */
  lineHeight: number;
  /** a black stroke under the fill (-webkit-text-stroke with paint-order: stroke), round(fontSize × ratio) px wide */
  strokeRatio?: number;
  /** CSS text-shadow: offset, blur radius, colour (px, not scaled with the font) */
  textShadow?: { dx: number; dy: number; blur: number; color: string };
  /** a box behind the text block, sized to it: padding 0.24 × fontSize above and below, 0.42 × fontSize each
   *  side, corner radius 0.28 × fontSize */
  plate?: { color: string };
  /** the page's entrance: opacity on the box, and `scale(scale) translateY(translateY px)` on the text block
   *  about its own centre (the translate is inside the scale, as the CSS transform list is written) */
  opacity: number;
  scale: number;
  translateY: number;
  tokens: CaptionToken[];
}

export interface CaptionToken {
  /** what is shown (displayText ?? text); empty tokens are left out */
  text: string;
  color: string;
  /** scale about the token's own centre (an emphasised word while it is spoken: 1.08) */
  scale?: number;
  /** an emphasised token carries an underline bar below it (a block 0.1 × fontSize high, radius 0.05 × fontSize,
   *  0.01 × fontSize under the text) which takes up its height whether or not it is drawn; `shown` once the word
   *  is spoken, with a glow (box-shadow 0 0 0.08 × fontSize) of the same colour */
  underline?: { color: string; shown: boolean };
  /** a monospace pill: 0.88 em type on rgba(255,255,255,0.12) */
  code?: boolean;
  /** an image before the token (a file under the public dir), 2.5 × fontSize high */
  badge?: string;
}

export type Op = DrawOp | FillOp | CaptionOp;

export interface DrawList {
  frame: number;
  /** the frame's composition time, ms */
  tMs: number;
  /** in paint order. evaluate() makes pictures today; fills and captions are for the components still to come */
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
