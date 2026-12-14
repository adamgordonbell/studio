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
  /** a still image (png, jpeg): one frame, `fps` is 0 */
  still?: boolean;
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

/**
 * A colour look (studio.yaml `effects: <recording>: grade:`, docs/effects.md), after the measured grade. Native
 * renderer only. Each field is optional and its absence is the identity. On gamma-encoded RGB 0..1, in this order:
 *   1. exposure (stops) and white balance (temperature, tint: −1..1), as gains in linear light
 *   2. contrast about `pivot` (0.435, mid grey), then saturation (Rec. 709 luma kept)
 *   3. lift / gamma / gain per channel: out = (gain × (x + lift × (1 − x)))^(1/gamma)
 *   4. a 3D LUT (.cube, a file under the public dir), mixed in at lutMix
 */
export interface LookEffect {
  type: "look";
  exposure?: number;
  temperature?: number;
  tint?: number;
  contrast?: number;
  pivot?: number;
  saturation?: number;
  lift?: [number, number, number];
  gamma?: [number, number, number];
  gain?: [number, number, number];
  lut?: string;
  lutMix?: number;
  /** 0..1: darkens toward the edges of the drawn part (the crop), that much at its corners (an image collage's
   *  grade=match, ./collage.ts) */
  vignette?: number;
}

/**
 * Teeth whitening inside the mouth (docs/effects.md). Native renderer only. `mouth` is the open mouth's outline for
 * this op's source frame, in source pixels (x, y, x, y, …, a closed curve): from the recording's mouth track
 * (src/tools/mouth.ts), picked at srcTimeMs. With no outline (no face, the mouth closed) evaluate() leaves the
 * effect out. Within the outline, feathered by `feather` px, pixels that are light (L* above `cavity`) and more
 * yellow than red (teeth, not lips or gums) lose `strength` of their yellow (b*) and 0.3 × strength of their red
 * (a*), and gain strength × `lift` L*. strength 0 changes nothing.
 */
export interface TeethEffect {
  type: "teeth";
  strength: number;
  lift: number;
  cavity: number;
  feather: number;
  /** 0..1, absent = 0: prep whiten's maths (src/effects.ts TeethConfig) */
  neutral?: number;
  mouth: number[];
}

/**
 * Sub-frame motion blur on a whip or zoom switch (src/compositor/whip.ts, docs/transitions.md § Whip and zoom).
 * Consecutive picture ops carrying the same `group` (both shots of the video layer) are drawn as one layer; the
 * layer is then drawn `samples` times, each copy moved as the picture moved at one instant across the shutter, and
 * the copies averaged with equal weight (renderer/src/smear.rs).
 *   linear: copy i is offset by t·(dx, dy) layout px, t evenly spaced over [−½, ½]: a streak along (dx, dy). The
 *           average is then blurred along the same line by half the spacing, so the copies join.
 *   radial: the layer as if scaled by 1 + t·amount about (cx, cy) layout px, t over [0, 1], and averaged: streaks
 *           out from the centre. Drawn once and blurred by the zoom blur shader, the punch's (ZoomBlurEffect), with
 *           a slight twist; `samples` above 1 turns it on (the shader picks its own taps).
 * Copies read past the layer's edge by repeating its edge pixels (clamp). `lift` (0..1) then moves every pixel
 * that far toward white: out = c + lift × (1 − c), the whip's flash. `samples` 1 is the lift alone.
 */
export interface SmearEffect {
  type: "smear";
  group: string;
  kind: "linear" | "radial";
  samples: number;
  dx?: number;
  dy?: number;
  cx?: number;
  cy?: number;
  amount?: number;
  lift?: number;
}

/**
 * A camera punch's zoom blur (docs/parallax.md § Moves, `mblur=`): consecutive ops carrying the same `group` (one
 * plane of a move with depth: the room and its plate, the person, the near layer) are drawn as one layer, and each
 * pixel of it is averaged along its line towards (cx, cy) layout px, the point the camera scales about, as the layer
 * would look scaled by 1 → 1 + `amount` across the shutter (renderer/src/zoomblur.rs, one runtime shader). A streak
 * is `amount` × its distance from the centre long: nothing at the eyes, longest in the corners. Within `clear`
 * layout px of the centre the amount fades in, so the face stays sharp.
 */
export interface ZoomBlurEffect {
  type: "zoomBlur";
  group: string;
  cx: number;
  cy: number;
  amount: number;
  clear?: number;
}

export type Effect = GradeEffect | LookEffect | TeethEffect | BlurEffect | SmearEffect | ZoomBlurEffect;

/**
 * CSS opacity on a container (an image stack fading as a whole, a card inside it popping in). Consecutive ops that
 * name the same layer id are drawn into one transparent layer, source-over, each with its own opacity; the layer is
 * then put on the frame (or on the layer around it) at the layer's opacity. In Skia terms, saveLayer with alpha.
 * `layers` on an op lists the layers it is in, outermost first; an op with none is drawn straight onto the frame.
 */
export interface OpLayer {
  id: string;
  opacity: number;
}

/** A rounded rect an op is clipped to as well as its own `dst` (a contained picture inside its card's corners). */
export interface RoundClip extends Rect {
  rx: number;
  ry: number;
}

/**
 * A CSS border and box-shadow, on any op with a `dst`:
 *
 * `dst` is the box's padding box (what the picture or fill covers). The border is a ring of `width` just OUTSIDE
 * dst's edge: the border box is dst grown by `width` on every side, its corner radii grown by the same. (The
 * corner PiP's 3 px border is inside the PiP's nominal size, so its dst is already 3 px in from that.) Nothing
 * of the op's own is under the ring: it is drawn over whatever is behind.
 *
 * The shadow is cast by the border box (dst when there is no border): that shape offset by (dx, dy), blurred with a
 * Gaussian of sigma = blur / 2, in `color`, and drawn only OUTSIDE the border box (CSS never paints a box-shadow
 * under its box, which shows through a translucent border or a picture with alpha).
 */
export interface Border {
  width: number;
  color: string;
}
export interface Shadow {
  dx: number;
  dy: number;
  blur: number;
  color: string;
}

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
  /** in order: grade, look and teeth on the picture, then blur (see BlurEffect.stage) */
  effects: Effect[];
  /** CSS mix-blend-mode when not normal (a deck region with blend: screen) */
  blend?: string;
  /** a border around dst, following its corners (the corner PiP's 3px white 15%): see Border */
  border?: Border;
  /** a drop shadow outside the box (see Shadow) */
  shadow?: Shadow;
  /** degrees clockwise about dst's centre, applied to the finished layer (border, shadow and `clip` turn with it) */
  rotation?: number;
  /** `src` is a still image (png, jpeg): srcFrame and srcTimeMs are 0 */
  still?: boolean;
  /** edges faded out, each a fraction of the picture's width or height (a zoomed screenshot whose lines run on) */
  fade?: { left?: number; right?: number; top?: number; bottom?: number };
  /** decoded to srcTimeMs but not drawn: a recording a photo card covers, kept decoding for when it shows again */
  decodeOnly?: boolean;
  /** a second clip, in the op's own unrotated space: the picture shows only inside it as well as inside dst */
  clip?: RoundClip;
  /** the opacity layers the op is drawn in, outermost first (see OpLayer) */
  layers?: OpLayer[];
  /** the mattes this op sits behind ("person"): an occluder op follows it (see OccluderOp, docs/layers.md) */
  behind?: string[];
  /** a camera move with depth (docs/parallax.md): which of its planes this op is. The room's picture op is followed
   *  by the plate and the person (occluders); a layer behind the person is cut out by the person's plane */
  plane?: "room" | "plate" | "person" | "near";
}

/**
 * A recording cut out by its matte, over the ops marked `behind` it (docs/layers.md). Everything but `kind` and
 * `matte` is the picture op it belongs to (the camera, a PiP), copied: the same source frame, crop, dst, corners,
 * clip, rotation, opacity, grade and effects. It draws that picture again with the matte as a soft alpha, so the
 * person lands exactly on the picture below and follows its PiP box, zoom and moves. The picture's border and
 * shadow are left off (they are drawn once, under it), and it is in no blur group of its own.
 */
export interface OccluderOp extends Omit<DrawOp, "kind" | "behind"> {
  kind: "occluder";
  matte: MatteRef;
}

/** The matte frame an occluder uses as alpha: a frame of a grey video (luma 0..255 = coverage 0..1, full range). */
export interface MatteRef {
  /** what it cuts out ("person") */
  name: string;
  /** the matte file (relative to the project / public dir) and the time in it to show, ms */
  src: string;
  srcTimeMs: number;
  /** the picture op's crop, in the matte's pixels (the matte is smaller than the recording) */
  crop: Rect;
  /** layout px the matte's edge is moved out (dilate, > 0) or in (erode, < 0) before it is used; absent = 0 */
  grow?: number;
  /** a Gaussian blur on the matte, sigma in layout px, after `grow`; absent = 0 */
  feather?: number;
  /** the matte is an image (grey PNG, white = keep), not a matte video: a static mask (a near object's, or a photo
   * card's person, docs/photo-cards.md) */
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
  border?: Border;
  shadow?: Shadow;
  layers?: OpLayer[];
  /** the mattes it sits behind (see DrawOp.behind) */
  behind?: string[];
}

/**
 * One caption page as CaptionPhrase.tsx shows it this frame: everything but the text layout, which needs the font
 * (the renderer measures, wraps and draws). All lengths are layout px; em-relative sizes are stated as ratios of
 * the font size the renderer settles on (CAPTION_EM in ./caption.ts holds the same ratios for the component).
 *
 * Font size. fontSize = min(maxFontSize, the size at which `longestWord` is exactly `maxWidth` wide). The fit
 * (@remotion/layout-utils fitText) measures the word's advance width on one line in `fontFamily` at
 * `fitFontWeight` (400: fitText is not told the style's weight, so it measures the regular face, `fitFontFile`),
 * at 100 px, and scales: fontSize = maxWidth / widthAt100px × 100. The type is then set in `fontWeight`
 * (`fontFile`). A page's fontSize is the same on every frame it shows.
 *
 * Layout, as the browser does it:
 *  - The text block is a column-flex item centred in `box` both ways. Its content width is
 *    min(maxWidth, the text's width on one line); when the text wraps, the block is maxWidth wide (it does not
 *    shrink to the longest line). It may be taller than `box` (it stays centred and runs out both ends).
 *  - Lines are centred (text-align: center), line boxes `lineHeight` × fontSize high.
 *  - Each token is one unbreakable inline-block; tokens are joined by one ordinary space in the block's own font
 *    (lines break only at those spaces). `badge`: an inline image before the token, 2.5 × fontSize high (width by
 *    its aspect), vertically centred on the line (vertical-align: middle), 0.1 × fontSize to its right, with
 *    drop-shadow(0 2px 6px rgba(0,0,0,0.5)).
 *  - `code`: the token is in `codeFontFamily` at 0.88 × fontSize on a rgba(255,255,255,0.12) pill: padding
 *    0.04 × fontSize above and below, 0.12 × fontSize each side, radius 0.15 × fontSize, margin 0.02 × fontSize
 *    each side.
 *  - `underline`: the token's inline-block holds a bar under its text: a block the token's width,
 *    0.1 × fontSize high, radius 0.05 × fontSize, 0.01 × fontSize below the text's line box. It takes its height
 *    whether or not it is drawn, so a line with an emphasised token is 0.11 × fontSize taller below the baseline
 *    than one without. Drawn (`shown`) once the word is spoken, in `color`, with a glow: box-shadow
 *    0 0 0.08 × fontSize in the same colour.
 *  - `scale` on a token: about the centre of its inline-block (its text and its bar), without moving its
 *    neighbours.
 *
 * Paint:
 *  - `plate`: a box behind the text block: the block grown by 0.24 × fontSize above and below and 0.42 × fontSize
 *    each side, corner radius 0.28 × fontSize, in `plate.color`. A page with a plate has no stroke and no shadow.
 *  - `strokeRatio`: a black stroke round(fontSize × strokeRatio) px wide, centred on each glyph's outline and
 *    painted under the fill (-webkit-text-stroke with paint-order: stroke), so half of it shows outside the glyph.
 *    The width is the same px on a code token's smaller type.
 *  - `textShadow`: under stroke and fill.
 *  - Then the page's entrance: `scale(scale) translateY(translateY px)` on the text block (plate included) about
 *    its own centre: the translate is inside the scale, so the block moves down translateY × scale px. `opacity`
 *    is on the whole page.
 *
 * Colours are resolved (the theme's accent, the plate's flips). The component eases a token's colour, scale and
 * underline with a CSS transition of `transitionMs` (ease-out); a headless render catches it at an arbitrary point
 * or not at all, so the op states the finished state.
 *
 * On the frame a page starts, the page before it is still up (a second caption op under it): with the pop
 * entrance both show for that one frame; with the fade the new page is at opacity 0 and is left out.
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
  /** the family, one of the header's `fonts` (CaptionPhrase sets "Montserrat"; docs/fonts.md) */
  fontFamily: string;
  fontWeight: number;
  /** the bundled file of that weight (src/renderer/fonts/Montserrat-Bold.ttf); advisory: the renderer takes the
   *  face from the header's `fonts`, which a project can point elsewhere */
  fontFile: string;
  /** the weight the longest word's fit is measured in (400), and its file */
  fitFontWeight: number;
  fitFontFile: string;
  /** a code token's font stack (CSS font-family); its first family, JetBrains Mono, is bundled and in the header's fonts */
  codeFontFamily: string;
  /** line height as a multiple of the font size */
  lineHeight: number;
  /** a black stroke under the fill (-webkit-text-stroke with paint-order: stroke), round(fontSize × ratio) px wide */
  strokeRatio?: number;
  /** CSS text-shadow: offset, blur radius, colour (px, not scaled with the font) */
  textShadow?: Shadow;
  /** a box behind the text block, sized to it: padding 0.24 × fontSize above and below, 0.42 × fontSize each
   *  side, corner radius 0.28 × fontSize */
  plate?: { color: string };
  /** the page's entrance: opacity on the box, and `scale(scale) translateY(translateY px)` on the text block
   *  about its own centre (the translate is inside the scale, as the CSS transform list is written) */
  opacity: number;
  scale: number;
  translateY: number;
  /** which entrance that is: a pop on a spring (5 frames) or a 4-frame fade */
  entrance: "spring" | "fade";
  /** frames since the page came up (0 on its first frame) */
  pageFrame: number;
  /** the composition time the words are lit by: a token is spoken while startMs ≤ tMs < endMs */
  tMs: number;
  /** when the page comes up and when the next one replaces it, composition ms */
  pageStartMs: number;
  pageEndMs: number;
  /** the unspoken and the spoken word's colours (each token's `color` is one of the two) */
  baseColor: string;
  activeColor: string;
  /** the component's CSS transition on a token's colour, scale and underline (not applied here: see above) */
  transitionMs: number;
  tokens: CaptionToken[];
  /** the mattes it sits behind (see DrawOp.behind) */
  behind?: string[];
}

export interface CaptionToken {
  /** what is shown (displayText ?? text); empty tokens are left out */
  text: string;
  color: string;
  /** not yet spoken, being spoken, or spoken */
  state: "upcoming" | "active" | "past";
  /** when the word is spoken, composition ms */
  startMs: number;
  endMs: number;
  /** the word is emphasised (**bold** in the script): it carries `underline`, and `scale` while spoken */
  emphasis?: boolean;
  /** scale about the token's own centre (an emphasised word while it is spoken: 1.08) */
  scale?: number;
  /** a keyword (`*word*` in the script): drawn in the accent from the moment its page shows, popping when spoken */
  keyword?: boolean;
  /** an emphasised token carries an underline bar below it (a block 0.1 × fontSize high, radius 0.05 × fontSize,
   *  0.01 × fontSize under the text) which takes up its height whether or not it is drawn; `shown` once the word
   *  is spoken, with a glow (box-shadow 0 0 0.08 × fontSize) of the same colour */
  underline?: { color: string; shown: boolean };
  /** a monospace pill: 0.88 em type on rgba(255,255,255,0.12) */
  code?: boolean;
  /** an image before the token (a file under the public dir), 2.5 × fontSize high */
  badge?: string;
}

/**
 * A run of shaped glyphs (editorial type, ./type.ts): glyph ids placed by the planner from the renderer's own
 * shaping (`studio-render --shape`), so the renderer only draws them. A line, a word or one glyph, with the state of
 * its entrance at this frame: opacity, a blur, a vertical stretch and a soft-edged wipe.
 */
export interface TextOp {
  kind: "text";
  z: number;
  layer: string;
  component: string;
  entry: number;
  /** a font file in the renderer's fonts folder (src/renderer/fonts) */
  font: string;
  /** px per em, layout px */
  size: number;
  /** CSS colour */
  color: string;
  /** an outline under the fill: colour and width (layout px, centred on the letter's edge) */
  stroke?: { color: string; width: number };
  /** a soft drop shadow: colour, Gaussian sigma, y offset, (optional) x offset and spread, the letters grown by
   *  that much all round before the blur (layout px) */
  shadow?: { color: string; sigma: number; dy: number; dx?: number; spread?: number };
  glyphs: number[];
  /** each glyph's pen x, layout px */
  xs: number[];
  /** the baseline, layout px */
  y: number;
  opacity: number;
  /** Gaussian sigma along x and y, layout px */
  blur?: [number, number];
  /** [scale, y]: the run stretched vertically by `scale` about the line at `y` */
  stretch?: [number, number];
  /** [x0, x1]: shown fully left of x0, not at all right of x1, a linear ramp between (the wipe's soft edge) */
  wipe?: [number, number];
  /** the fill as a linear ramp from `color` at `from` to this colour at `to` (layout px) */
  gradient?: { color: string; from: [number, number]; to: [number, number] };
  layers?: OpLayer[];
  /** the mattes it sits behind ("person"): an occluder follows it (docs/layers.md) */
  behind?: string[];
}

/**
 * Hand-drawn strokes (a mark, src/compositor/callout-mark.ts, docs/callouts.md): polylines already trimmed to how far
 * they are drawn this frame, in layout px. Each path is drawn with round joins; with `widths` (one per point) each
 * segment is its own line of the mean of its two ends' widths, so the stroke tapers. The paths are drawn opaque into
 * one layer, which is put down at `opacity` with `blend` (overlaps do not darken). `shadow` goes under them, in the
 * same layer.
 */
export interface StrokeOp {
  kind: "stroke";
  z: number;
  layer: string;
  component: string;
  entry: number;
  paths: StrokePath[];
  /** CSS colour */
  color: string;
  opacity: number;
  /** CSS mix-blend-mode of the layer when not normal (a highlighter on a light page: multiply) */
  blend?: string;
  /** round (a pen) or butt (a highlighter's flat ends) */
  cap: "round" | "butt";
  /** a soft shadow under the strokes: colour, Gaussian sigma and y offset (layout px) */
  shadow?: { color: string; sigma: number; dy: number };
  layers?: OpLayer[];
  behind?: string[];
}

export interface StrokePath {
  /** x, y, x, y, … layout px */
  points: number[];
  /** the width at each point (layout px); absent: `width` all along */
  widths?: number[];
  width: number;
}

/**
 * A polyline or polygon in layout px (a chart's line, the area under it: ./chart.ts). The planner has already
 * smoothed and trimmed it, so the renderer only strokes or fills the points it is given (renderer/src/path.rs).
 */
export interface PathOp {
  kind: "path";
  z: number;
  layer: string;
  component: string;
  entry: number;
  /** x, y, x, y, … in layout px */
  points: number[];
  /** close the shape (a filled area) */
  closed?: boolean;
  /** a stroke along the points: round caps and joins, `width` layout px */
  stroke?: { color: string; width: number };
  /** fill the shape: a flat colour, or a vertical ramp from `color` at y0 to `color2` at y1 (clamped beyond) */
  fill?: { color: string; gradient?: { y0: number; y1: number; color2: string } };
  /** a Gaussian blur of the whole path, sigma in layout px (a glow drawn under the line) */
  blur?: number;
  opacity: number;
  layers?: OpLayer[];
  /** the mattes it sits behind (see DrawOp.behind) */
  behind?: string[];
}

export type Op = DrawOp | FillOp | CaptionOp | OccluderOp | TextOp | StrokeOp | PathOp;

/** A picture op (a recording's frame or a still); ops from before `kind` existed have none. */
export const isPicture = (o: Op): o is DrawOp => o.kind === undefined || o.kind === "picture";

export interface DrawList {
  frame: number;
  /** the frame's composition time, ms */
  tMs: number;
  /** in paint order: pictures (no `kind`), fills (the image stack's backdrop and cards), caption pages, and
   *  occluders (a recording cut out by its matte, over the ops marked `behind`) */
  ops: Op[];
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
  /** components the composition uses that evaluate() does not draw (mask, the React overlays) */
  unsupported: Record<string, number>;
  /** the font files text is drawn in, and the families searched for a glyph the text's font lacks, in order
   *  (./fonts.ts, docs/fonts.md). A header without them is from before: the renderer uses its --fonts folder. */
  fonts: DrawListFont[];
  fontFallback: string[];
}

/** A font file: `path` is under the public dir, or `studio:<file>` for one in the renderer's --fonts folder. */
export interface DrawListFont {
  family: string;
  weight: number;
  style: "normal" | "italic";
  path: string;
}
