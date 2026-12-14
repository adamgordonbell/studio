// Shared types for timeline.json
// Used by both the compiler (output) and renderer (input).

import type { ChartAction } from "./chart";
import type { TitleFamilyAction } from "./titles";

export type PipShape = "wide" | "square" | "circle";

export interface Theme {
  fg: string;
  bg: string;
  accent: string;
  secondary: string;
  primary: string;
  panelBg: string;
  titleBg: string;
  titleText: string;
  font: string;
  pipShape?: PipShape;
  /** PiP zoom about the face (1 = the whole frame, cover-fit); >1 crops in on the head */
  pipZoom?: number;
  /** Hide Descript seams: the framing on the host toggles by this much at every seam (0.12 = 1.0x <-> 1.12x). */
  seamPunch?: number;
  /** The dark list gradient's colour, as "r, g, b" (default a navy, "14, 20, 36"). */
  listBg?: string;
}

export type Position =
  | "full"
  | "contain"
  | "center"
  | "top"
  | "bottom"
  | "right"
  | "left"
  | "pip-tl"
  | "pip-tr"
  | "pip-bl"
  | "pip-br";

export interface Token {
  /** The spoken word (matched against transcript) */
  text: string;
  /** Display text if different from spoken (from inline rewrites). Renderer uses this if set, falls back to text. */
  displayText?: string;
  /** Start time in milliseconds (from transcript) */
  startMs: number;
  /** End time in milliseconds (from transcript) */
  endMs: number;
  /** Token is within a **bold** range — emphasized in captions. */
  emphasis?: boolean;
  /** Token is within a `backtick` range — code-styled in captions. */
  code?: boolean;
  /** Token is within a `*star*` range — a keyword: drawn in the accent colour, popping when spoken. */
  keyword?: boolean;
  /** Inline badge image filename (from badge verb). */
  badge?: string;
}

export interface CaptionPage {
  tokens: Token[];
  text: string;
  startMs: number;
  endMs: number;
  /** The longest display word on this page (for font sizing). */
  longestWordText: string;
}

export interface ListItem {
  text: string;
  revealMs?: number;
  icon?: string;
}

export interface ListSegment {
  title: string;
  items: ListItem[];
  startMs: number;
  listStyle: ListStyle;
  listLayout: ListLayout;
  panelSide: ListSide;
  panelSize: ListSize;
  panelStartMs: number;
  panelEndMs: number;
}

export interface Anchor {
  /** Anchor index within the phrase line (1-based) */
  index: number;
  /** The anchored word(s) */
  word: string;
  /** Start time of the anchored word in milliseconds */
  startMs: number;
  /** End time in milliseconds (only set for multi-word bold ranges) */
  endMs?: number;
  /** From a `[spoken|shown]` rewrite, not from emphasis: it takes a number, but is never an implied deck click */
  rewrite?: boolean;
  /**
   * The marker that made it: `**bold**` only marks a time; `_italic_` is also a deck click in a scene
   * (src/deck/scene-defaults.ts); `__underline__` only marks a time. Absent on a rewrite.
   */
  marker?: "bold" | "italic" | "underline";
}

// --- Actions: discriminated union on verb ---

/** Anchor reference: a numbered anchor [1], [2], ... or [^] (phrase-start). */
export type AnchorRef = number | "^";

interface TimingOffsets {
  padStart?: number; // ms (negative = earlier, positive = later)
  padEnd?: number; // ms (negative = earlier, positive = later)
}

export type ImgAnimation = "slide-down" | "slide-up" | "fade";

// --- Camera-switch transitions (`> switch`, `> active … anim=`) and PiP entrance/exit ---

/** How one camera switch shows the incoming shot. `cut` is the default and shows it at the cut. `whip` and `zoom`
 *  smear the cut with sub-frame motion blur (docs/transitions.md § Whip and zoom). */
export type SwitchType = "cut" | "fade" | "push" | "slide" | "whip" | "zoom";
/** Direction the incoming shot moves for `push` and `slide` (`left` = it enters from the right edge). */
export type SwitchDir = "left" | "right" | "up" | "down";
/** How the PiP enters and leaves. `scale` (the default) grows from its corner while fading. */
export type PipAnimation = "scale" | "fade" | "slide" | "none";
/** Standing switch transition: how every camera switch after `> switch` behaves. */
export interface SwitchDirective {
  type: SwitchType;
  /** Total length, centred on the cut. */
  durationMs: number;
  /** Standing PiP entrance/exit animation. */
  pip?: PipAnimation;
  /** How a bare push/slide picks its direction: `mirror` (default) goes out one way and back the
   *  other every time; `vary` turns each round trip a quarter (left, up, right, down, …). */
  dirs?: "mirror" | "vary";
  /** false (`blur=off`): the moving transitions after this — push/slide switches, the PiP's
   *  entrance and exit, a list panel's slide-in — render without motion blur. */
  blur?: boolean;
  /** `pip-ms=`: length of the PiP's entrance and exit (default PIP_ENTER_MS / PIP_EXIT_MS). */
  pipMs?: number;
  /** `pip-gap=`: space between the PiP and a non-cut switch next to it. The PiP leaves before the
   *  switch starts and arrives after it ends, plus this (default 0; negative lets them overlap). */
  pipGap?: number;
  /** `flash=`: the brightness bump on a whip or zoom, 0..1 (default WHIP_FLASH / ZOOM_FLASH; 0 = none). */
  flash?: number;
}
/** One switch's override, from `anim=<type>[-<dir>][:<ms>]` on `> active`. */
export interface SwitchAnim {
  type: SwitchType;
  dir?: SwitchDir;
  durationMs?: number;
}

export interface ShotAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "shot";
  src: string;
  pos?: Position;
  dur?: number; /* ms */
  /** dur=next: hold until the next shot or camera switch */
  untilNext?: boolean;
  /** `sync` cues folded in (src/compiler/shot-sync.ts): clip moments on words, relative to the shot */
  sync?: { atMs: number; srcMs: number }[];
  /** the clip's own length (stampShotLengths), so a held shot freezes on its last frame */
  srcDurationMs?: number;
  /** clock=live: the clip on the composition's clock (a second camera of the same conversation) */
  live?: true;
  /** the crop point, "x% y%": focus= by hand, or the face (stampLiveShots) */
  focus?: string;
  /** `focus` cues folded in (src/compiler/shot-sync.ts): the crop point from each word on, relative to the shot */
  focusKeys?: { atMs: number; focus: string }[];
  /** `zoom=` push-in: the scale, the point it zooms to ("x% y%"), and when, on the clip's clock */
  zoom?: number;
  origin?: string;
  zoomAtMs?: number;
  /** `zoom=auto`: plan zooms from the capture's cursor log. The compiler fills in the two below
   *  (src/screen-zoom/load.ts). The full render reads the capture at its own size, so a 2x zoom stays sharp. */
  autoZoom?: true;
  zoomKeys?: { t: number; dur: number; scale: number; x: number; y: number }[];
  /** Where the clip starts on the capture's clock (a mark clip: the mark's time). */
  zoomOffsetMs?: number;
  /** Set by the planner on a shot that follows another directly: it crossfades in over the last one. */
  fadeInMs?: number;
  /** `in=slide`: arrive by pushing the shot before off to the left (the planner sets the two below). */
  enter?: "slide";
  slideInMs?: number;
  /** On the shot being pushed out: when (ms into it) and for how long. */
  slideOutAtMs?: number;
  slideOutMs?: number;
}
interface OverlayAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "overlay";
  src: string;
  pos?: Position;
  dur?: number;
  /** a kit graphic's beats, ms from its start (materialize.ts), for `motion pacing` */
  marks?: number[];
  /** a kit graphic's area left for the host (materialize.ts): the video moves there */
  host?: { side: "left" | "right"; widthFrac: number };
}
interface ImgAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "img";
  src: string;
  pos?: Position;
  dur?: number;
  anim?: ImgAnimation;
  zoom?: number;
}
interface SfxAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "sfx";
  src: string;
  vol?: number;
}
interface JumpAction {
  anchor: AnchorRef;
  verb: "jump";
  amount?: number;
}
interface JumpHoldAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "jump-hold";
  amount?: number;
  dur?: number;
}
/** Deck: go to slide N at click K (timing-only; materialized into the deck track's video). */
export interface SlideAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "slide";
  /** by number, or by the slide's `name:` (slideName); the click by number, or by one of its `steps:` (stepName) */
  slide?: number;
  slideName?: string;
  click?: number;
  stepName?: string;
  deck?: string;
}
/** Kit graphic (timing-only until src/graphic/materialize.ts renders it and swaps in an overlay or shot). */
export interface GraphicAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "graphic";
  id: string;
  as: "overlay" | "shot";
  pos?: Position;
  dur?: number; /* ms */
}
/** Graphic beat: put a kit graphic's named moment on this word (timing-only; folded into the
 *  graphic's render by src/graphic/materialize.ts and dropped before flatten). */
/** Shot sync: the shot above's clip moment srcMs lands on this word (timing-only; folded into the
 *  shot by src/compiler/shot-sync.ts and dropped before flatten). */
export interface SyncAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "sync";
  srcMs: number;
}
/** Shot focus: from this word the shot above keeps this part of its clip ("x% y%"), sliding there (timing-only;
 *  folded into the shot by src/compiler/shot-sync.ts and dropped before flatten). */
export interface FocusAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "focus";
  focus: string;
}
export interface BeatAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "beat";
  name: string;
}
/** Deck: advance `count` clicks from wherever the deck is (timing-only). */
export interface ClickAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "click";
  count: number;
  deck?: string;
}
/** Go to a named step of the current slide (its `steps:` frontmatter). */
export interface StepAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "step";
  stepName: string;
  deck?: string;
}
interface ListAction {
  anchor: AnchorRef;
  verb: "list";
  text: string;
  icon?: string;
  reveal?: boolean;
}
interface ListSectionIntroAction {
  anchor: AnchorRef;
  verb: "list-section-intro";
  title: string;
}
interface ListOpenAction {
  anchor: AnchorRef;
  verb: "LIST";
  title: string;
  side?: ListSide;
  size?: ListSize;
  style?: ListStyle;
  layout?: ListLayout;
  active?: string;
}
interface TitleAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "title";
  text: string;
  dur?: number;
  pos?: "left" | "right" | "center" | "top";
  icon?: "check" | "cross" | "shield" | "lightning" | "warning" | "rocket";
}
/** Where an editorial type block sits around the speaker's face (docs/editorial-type.md). */
export type TypePlace = "auto" | "above" | "behind" | "below";
/** How a line of an editorial type block arrives: a soft-edged wipe, letters out of a blur, or a vertical stretch. */
export type TypeEntrance = "wipe" | "blur" | "stretch" | "pop" | "focus";
/** `type "LINE / LINE / LINE"`: an editorial block of big type around the face, timed to its words. */
export interface TypeAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "type";
  /** the block's lines, top to bottom, as written (`/` between them) */
  lines: string[];
  /** front: foreground kinetic type, every line in front in a band over the chest, small lines and big ones */
  style?: "front";
  /** style=front: the big lines (indexes); the rest are small. Otherwise the *starred* key line, which tight
   *  framing's word look puts behind the head */
  hero?: number[];
  /** tight framing: lines keeps the block layout instead of the word look */
  look?: "lines" | "condensed";
  /** white type over a bright background: s1 drop shadow, s2 outline, s3 navy glow, s4 warm white; off */
  contrast?: "s1" | "s2" | "s3" | "s4" | "off";
  /** the s3 glow's colour (implies contrast=s3): navy, auto (picked from the footage), or a #hex */
  glow?: string;
  place?: TypePlace;
  /** every line's entrance; without it the block's biggest line pops and the rest wipe */
  in?: TypeEntrance;
  /** line (the default): a line enters on its first word; word: each word on its own */
  by?: "line" | "word";
  /** serif (the default: a condensed display serif) or sans */
  font?: "serif" | "sans";
  /** CSS colour of the type */
  color?: string;
  /** an outline round each letter, this colour (`stroke=on`: near-black) */
  stroke?: string;
  /** a soft drop shadow under the type, this colour (`shadow=on`: black at 55%) */
  shadow?: string;
  /** how much of the behind lines the person may hide: more or less than the default band (type-layout.ts OCCLUSION) */
  occlude?: "more" | "less";
  /** `gap=head`: in a tight framing, a behind line of two words or more is smaller and opens its word gap round the
   *  head, so only the head's edges clip it (type-layout.ts TIGHT.gapHead) */
  gap?: "head";
  /** per line, a shift after the layout, of the frame's width and height: `nudge="0,0/0.05,-0.02"` */
  nudge?: ([number, number] | undefined)[];
  /** the mattes the block's behind lines go behind (docs/layers.md): person, unless place= is above or below */
  behind?: string[];
  dur?: number;
}
/** How a screenshot card comes on and goes off (docs/callouts.md). */
export type CardMotion = "pop" | "slide" | "cut" | "fade";
/** Where a screenshot card sits: beside the face (auto), a side, or the middle. */
export type CardPlace = "auto" | "left" | "right" | "center";
/** `screenshot <image>`: a screenshot, tweet or document card over the frame (docs/callouts.md). */
export interface ScreenshotAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "screenshot";
  src: string;
  /** the name marks use to draw on it (`mark … on=<id>`); the file's name without its extension by default */
  id: string;
  place?: CardPlace;
  in?: CardMotion;
  out?: CardMotion;
  /** `size=`: the card's width as a fraction of the frame's (it is also kept within 80% of the height), or auto:
   *  from the text OCR reads in it (compile settles it to a number) */
  cardWidth?: number | "auto";
  /** zoom=on: the card zooms to its marks (off by default) */
  markZoom?: boolean;
  /** the scale the card has grown to by its end (the slow push), 1 for none */
  push?: number;
  /** the part of the image shown, fractions of it: x, y, w, h */
  crop?: [number, number, number, number];
  /** the point of the card the push grows about, fractions of the shown part */
  focus?: [number, number];
  /** degrees clockwise */
  tilt?: number;
  /** 0..1: the frame behind the card darkened by this much while it is up */
  dim?: number;
  /** corner radius, layout px */
  radius?: number;
  shadow?: boolean;
  dur?: number;
}
/** What a mark draws (docs/callouts.md). */
export type MarkKind = "arrow" | "circle" | "underline" | "box" | "highlight";
/** `mark <kind>`: a hand-drawn stroke drawn on over time, on a screenshot card or the frame (docs/callouts.md). */
export interface MarkAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "mark";
  kind: MarkKind;
  /** a screenshot's id, or "frame" (the default) */
  on: string;
  /** the target as fractions of the card's shown part (or of the frame): x, y, w, h */
  rect?: [number, number, number, number];
  /** the target found by OCR (Apple Vision) on the card's image, or on the picture under a frame mark */
  text?: string;
  /** which match of `text` (1 = the first, reading order) */
  nth?: number;
  /** arrow: where it points and where it starts, fractions like rect */
  to?: [number, number];
  from?: [number, number];
  color?: string;
  /** stroke width, layout px */
  width?: number;
  /** seconds the stroke takes to draw on */
  draw?: number;
  /** a mark on a card without dur= holds as long as the card */
  untilCard?: boolean;
  dur?: number;
}
/** How a collage image arrives: a hard cut (Oren John's), a quick fade-and-settle, a scale-up, a slide in from the
 *  nearest edge, or a cut under a white flash (docs/image-collage.md). */
export type CollageEntrance = "cut" | "pop" | "scale" | "slide" | "flash";
/** How a collage's images leave, all together at the block's end. */
export type CollageExit = "cut" | "fade" | "drop";
/** `collage a.jpg b.png …`: images placed round the speaker, behind them by default, each on its spoken word. */
export interface CollageAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "collage";
  /** the images, in the order they arrive (when no word times them otherwise) */
  images: string[];
  /** per image, the spoken word it enters on (`at="race/kubecon/-"`; `-` or a missing part: found from its name) */
  at?: (string | undefined)[];
  /** seconds between images that no word times (default: spread over the block's first half) */
  stagger?: number;
  in?: CollageEntrance;
  out?: CollageExit;
  /** flat (the default: square, no border or shadow, upright), card (rounded, white edge, shadow, a slight tilt) or
   *  cutout (the subject lifted out of its background, src/tools/subject-lift.ts, with a soft contact shadow) */
  look?: "flat" | "card" | "cutout";
  /** match (the default: each image pulled a little toward the scene's brightness and softness) or off */
  grade?: "match" | "off";
  /** auto (the default: beside and above the head) or wide (one big picture across the top, the head in front) */
  place?: "auto" | "wide";
  /** a factor on every image's size (`size=`, default 1) */
  scale?: number;
  /** images may overlap the ones already up, as a pile, instead of keeping apart */
  stack?: boolean;
  /** the tilt's seed (look=card) */
  seed?: number;
  /** the mattes the images go behind (docs/layers.md): person, unless behind=none */
  behind?: string[];
  dur?: number;
}
/** How a photo card's camera arrives and leaves (docs/photo-cards.md). */
export type PhotoCardMove = "zoom" | "whip" | "focus" | "cut" | "freeze" | "unfreeze";
/** `photo-card <image> "LINE / LINE"`: a still cut into layers, lines between them, under one camera move. */
export interface PhotoCardAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "photo-card";
  /** the image, resolved like any media name, or "@freeze": the camera's frame at the cue */
  src: string;
  /** @freeze: the frame is the camera's at the cue's start plus atMs (`at=`, seconds) */
  freeze?: { atMs: number };
  /** the lines, top to bottom */
  lines: string[];
  /** the lines that go behind the person (indexes; `behind=` counts from 1) */
  backLines: number[];
  /** the camera's scale at the card's start and end: the push over the hold */
  push?: [number, number];
  in?: PhotoCardMove;
  out?: PhotoCardMove;
  /** false: no motion blur (`blur=off`) */
  blur?: boolean;
  /** each layer's share of the camera's move: a preset (flat, soft, strong, extreme, map) or [plate, behind,
   *  person, front] */
  depth?: string | [number, number, number, number];
  /** the lines drawn bigger (indexes; `big=` counts from 1) */
  big?: number[];
  /** the type's ramp colour at the baseline, "" for none (`ramp=off`) */
  ramp?: string;
  /** false: no grade or vignette on the photo (`grade=off`) */
  grade?: boolean;
  /** "any": Vision's subject lift instead of its person segmentation (an object, an animal) */
  subject?: "any";
  /** the crop: "full" or [x, y, w] fractions of the image (`frame=`; default: framed on the person) */
  frame?: "full" | [number, number, number];
  /** "bold": one interior letter of a long behind word may be all but hidden (`occlude=`; default readable) */
  occlude?: "bold";
  /** "off": no near layer (`fg=`; default auto) */
  fg?: "off";
  /** depth staging: the lines behind this much of the lines in front (`stage=on` is STAGE.ratio; off by default) */
  stage?: number;
  /** a planned camera move (`move=`): truck (sideways), pull (an outpainted photo's pull-out) */
  move?: "truck" | "pull";
  /** "depth": the lines come in after the photo, each at its own depth (`reveal=`; default with the photo) */
  lineReveal?: "depth";
  /** a background plate that replaces the made one (`plate=`) */
  plateFile?: string;
  /** the camera's drift over the card, of the frame's width and height */
  drift?: [number, number];
  /** the zoom's centre, 0..1 of the frame */
  zoomOrigin?: [number, number];
  /** a mask image that replaces Vision's person matte (`matte=`) */
  matteFile?: string;
  color?: string;
  shadow?: string;
  stroke?: string;
  nudge?: ([number, number] | undefined)[];
  dur?: number;
}
interface NameCardAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "name-card";
  name: string;
  title: string;
  logo?: string;
  pos?: "top";
  dur?: number;
}
/** A themed side card: icon + title + sub, or a photo with a caption, in the img's slot. */
export type InfoCardPos = "left" | "right" | "center";
export interface InfoCardAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "info-card";
  /** An emoji, a title-pill icon name (check, cross, …) or an image path. */
  icon?: string;
  title?: string;
  /** `*x*` in it is coloured with the theme's secondary, `_x_` with its accent. */
  sub?: string;
  /** Photo variant: the card is this image, cover-cropped, with the icon + title as a caption. */
  photo?: string;
  pos?: InfoCardPos;
  anim?: ImgAnimation;
  /** Its place in a pile of cards in the same slot (0 = the bottom card). */
  pile?: number;
  dur?: number;
}
interface LowerThirdAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "lower-third";
  text: string;
  logo?: string;
  pos?: "top";
  dur?: number;
}
interface ConfettiAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "confetti";
  dur?: number;
  intensity?: number;
}
interface TransitionAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "transition";
  type: "iris" | "gradient" | "dip";
  dur?: number;
  colors?: string;
}
interface SpeedometerAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "speedometer";
  value?: number;
  dur?: number;
}
interface TitleCardAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "title-card";
  text: string;
  dur?: number;
  /** false = no decorative rings: solid theme background with an accent rule under the text. */
  rings?: boolean;
  /** Slow fade-in over this many ms (instead of the spring slide-up) — a dip out of the video
   *  into the card, for an ending. */
  fadeMs?: number;
}
interface SequenceAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "sequence";
  text: string;
  dur?: number;
}
interface CompareAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "compare";
  left: string;
  right: string;
  dur?: number;
}
interface DefinitionAction {
  anchor: AnchorRef;
  verb: "definition";
  heading?: string;
  source?: string;
  /** Fixed body text (word-revealed) instead of the words spoken under the card — for when
   *  the take says the term but not the definition. */
  text?: string;
}
interface GaugeAction {
  anchor: AnchorRef;
  verb: "gauge";
}
interface BadgeAction {
  anchor: AnchorRef;
  verb: "badge";
  src: string;
}
interface StackAction extends TimingOffsets {
  anchor: AnchorRef;
  verb: "stack";
  src: string;
  bg?: string;
  dur?: number;
}
// --- Persistent verb actions (directive behavior) ---
type CameraAction = { anchor: AnchorRef; verb: "camera" } & CameraDirective;
interface ActiveAction {
  anchor: AnchorRef;
  verb: "active";
  name: string;
  /** Video shown picture-in-picture (`pip=`). */
  pip?: string;
  /** PIP corner (`pos=tl|tr|bl|br`; default tr). */
  pipPos?: string;
  /** This switch's transition (`anim=`), raw spec `<type>[-<dir>][:<ms>]`; else the standing `> switch`. */
  switchAnim?: string;
  /** This PiP's entrance/exit (`pip-anim=`); else the standing `> switch pip=`, else scale. */
  pipAnim?: PipAnimation;
}
interface SwitchAction extends SwitchDirective {
  anchor: AnchorRef;
  verb: "switch";
}
interface CaptionsAction {
  anchor: AnchorRef;
  verb: "captions";
  state: string;
}
interface CaptionStyleAction {
  anchor: AnchorRef;
  verb: "captionStyle";
  style: string;
  /** centre of the caption box, percent of the frame's height from the top (default: the style's own place) */
  y?: number;
  /** largest type size, px at the frame's own size (default: the style's) */
  font?: number;
  /** widest a caption may run, percent of the frame's width (default: the style's) */
  width?: number;
  /** words closer together than this many ms share a page (default 800); smaller = fewer words up at once */
  combine?: number;
  /** region:<id>: the captions sit in that region of the deck's slide while it shows one, else at y= */
  pos?: string;
  /** a rounded box behind each page, sized to its text: dark (white type) or light (dark type) */
  plate?: "dark" | "light";
  /** keywords=: automatic keyword rules on top of `*star*` words (bold, numbers); [] = none */
  keywords?: ("bold" | "numbers")[];
  /** pop=off: keywords don't pop when spoken */
  pop?: boolean;
}
interface ThemeAction {
  anchor: AnchorRef;
  verb: "theme";
  name: string;
}
interface LogoAction {
  anchor: AnchorRef;
  verb: "logo";
  src: string;
}
export type Action =
  | ShotAction
  | OverlayAction
  | ImgAction
  | SfxAction
  | JumpAction
  | JumpHoldAction
  | SlideAction
  | ClickAction
  | StepAction
  | BeatAction
  | SyncAction
  | FocusAction
  | GraphicAction
  | ListAction
  | ListSectionIntroAction
  | ListOpenAction
  | TitleAction
  | TypeAction
  | ChartAction
  | ScreenshotAction
  | MarkAction
  | CollageAction
  | PhotoCardAction
  | NameCardAction
  | InfoCardAction
  | LowerThirdAction
  | ConfettiAction
  | TransitionAction
  | SpeedometerAction
  | TitleCardAction
  | SequenceAction
  | CompareAction
  | DefinitionAction
  | GaugeAction
  | BadgeAction
  | StackAction
  | CameraAction
  | ActiveAction
  | SwitchAction
  | CaptionsAction
  | CaptionStyleAction
  | ThemeAction
  | LogoAction
  | TitleFamilyAction;

// --- Directives: typed interface ---

export type CameraDirective =
  | {
      preset: "slowZoom";
      amount?: number;
      zoom?: number;
      origin?: string;
      /** `breathe=off`: one push in from 1 to 1+amount across the whole window, no cycling. */
      breathe?: boolean;
      /** `period=` in seconds: the breathing cycle, instead of the planner's adaptive one. */
      period?: number;
      /** `parallax=` / `dof=`: the move as a 2.5D dolly, the person and the room at two depths (docs/parallax.md) */
      depth?: DepthMove;
      /** `sfx=off|auto|<name>`: the sound on this camera change (docs/sfx.md) */
      sfx?: string;
      /** the named move it was written as (`camera push|punch|vertigo|arc|pullout`, docs/parallax.md § Moves): the
       *  planner holds its framing until a cut and plans its way back out (§ Exits). A pullout's `amount` is how far
       *  out it starts, negative. */
      move?: CameraMoveName;
      /** the push's easing (`ease=`); absent = in (`pushEase`: eases in, then constant speed to the end) */
      ease?: CameraEase;
      /** `over=` seconds: the push takes this long from its start, then holds; absent = the whole window */
      over?: number;
      /** `hold=` seconds: how long a named move holds its framing past its window waiting for a cut before it eases
       *  back out (docs/parallax.md § Exits); absent = 15 */
      hold?: number;
      /** origin at the eyes (from the face bounds) unless `origin=` says, and never so close that the top of the
       *  head leaves the frame (a move's own default) */
      aim?: true;
    }
  | { preset: "static"; zoom?: number; origin?: string; sfx?: string };

/**
 * A slow zoom made a camera move with depth (docs/parallax.md): the person (the recording through its matte) moves
 * by the whole zoom, the room behind (a clean plate of it) by `1 − parallax` of it, so a locked-off shot reads as a
 * camera dollying in. Optionally the room is out of focus (`dof`), coming out of focus over `rackS`.
 */
export interface DepthMove {
  /** 0..1: how much less the room moves than the person. 0 = one plane (the slow zoom as it was); 1 = the room
   *  holds still */
  parallax: number;
  /** how far the person travels across the move, fractions of the frame's width and height (`drift=0.02,0`) */
  drift?: [number, number];
  /** the room's blur, a Gaussian sigma in px of a 1080-tall frame; absent or 0 = sharp */
  dof?: number;
  /** seconds the room takes to go from sharp to `dof` (a rack focus onto the person); absent = blurred throughout */
  rackS?: number;
  /** `near=off`: no near layer, even where the plate found a near object (a mic arm in front of the person);
   *  absent = `near=auto`, one where there is one. A move the near layer cannot follow (§ Near) defaults to off. */
  near?: false;
  /** `room=a,b`: the room's own scale at the start and the end of the move (× the zoom both planes share), in place
   *  of the one the parallax gives. `room=1.6,1` is a dolly zoom (the person holds, the room comes from 1.6 to 1) */
  room?: [number, number];
  /** `roomdrift=x,y`: how far the room travels, in place of `1 − parallax` of the person's drift */
  roomDrift?: [number, number];
  /** `free=on`: the person's drift is not held to covering the frame (the matte bounds them; the plate fills the
   *  strip they leave), for an arc */
  free?: true;
  /** `mblur=`: motion blur on each plane, from how far it travels in one frame (1 ≈ a 180° shutter) */
  mblur?: number;
  /** where the move starts from, when not at rest: the drifts the move before it ended on (the planner sets it on a
   *  pullout or a way out that continues a move, docs/parallax.md § Exits) */
  from?: { drift: [number, number]; roomDrift: [number, number] };
}

/** The named camera moves (docs/parallax.md § Moves). */
export type CameraMoveName = "push" | "punch" | "vertigo" | "arc" | "pullout";
/** A push's easing: in (`pushEase`), out (fast start, settles), inout (smoothstep) or linear. */
export type CameraEase = "in" | "out" | "inout" | "linear";

/** Argument values for a DepthMove, from `parallax=`, `dof=`, `rack=`, `drift=`, `near=`, `room=`, `roomdrift=`,
 *  `free=` and `mblur=` (strings as written). Undefined when none is given; throws on a value that is not one. */
export function parseDepthMove(get: (key: string) => string | undefined): DepthMove | undefined {
  const raw = {
    parallax: get("parallax"),
    dof: get("dof"),
    rack: get("rack"),
    drift: get("drift"),
    near: get("near"),
    room: get("room"),
    roomdrift: get("roomdrift"),
    free: get("free"),
    mblur: get("mblur"),
  };
  if (Object.values(raw).every((v) => v === undefined)) return undefined;
  const num = (key: string, v: string, lo: number, hi: number): number => {
    const n = Number(v);
    if (!/^-?\d*\.?\d+$/.test(v) || n < lo || n > hi)
      throw new Error(`camera ${key}= wants a number ${lo}–${hi}, got "${v}"`);
    return n;
  };
  const pair = (key: string, v: string, lo: number, hi: number, both = false): [number, number] => {
    const parts = v.split(/[,\s]+/);
    if (parts.length > 2 || (both && parts.length !== 2))
      throw new Error(`camera ${key}= wants ${both ? "a,b" : "x or x,y"}, got "${v}"`);
    return [num(key, parts[0], lo, hi), parts[1] === undefined ? 0 : num(key, parts[1], lo, hi)];
  };
  // above 1 the room recedes as the person comes in (a counter-zoom)
  const parallax = raw.parallax === undefined ? 0 : num("parallax", raw.parallax, 0, 2);
  let dof: number | undefined;
  if (raw.dof === "on") dof = DOF_DEFAULT;
  else if (raw.dof !== undefined && raw.dof !== "off") dof = num("dof", raw.dof, 0, 40);
  const rackS = raw.rack === undefined ? undefined : num("rack", raw.rack, 0, 600);
  if (rackS !== undefined && !dof) throw new Error("camera rack= racks the focus of dof=: give dof=on or a blur");
  const drift = raw.drift === undefined ? undefined : pair("drift", raw.drift, -0.2, 0.2);
  if (raw.near !== undefined && raw.near !== "auto" && raw.near !== "off")
    throw new Error(`camera near= wants auto or off, got "${raw.near}"`);
  const room = raw.room === undefined ? undefined : pair("room", raw.room, 1, 3, true);
  const roomDrift = raw.roomdrift === undefined ? undefined : pair("roomdrift", raw.roomdrift, -0.2, 0.2);
  if (raw.free !== undefined && raw.free !== "on" && raw.free !== "off")
    throw new Error(`camera free= wants on or off, got "${raw.free}"`);
  const mblur = raw.mblur === undefined ? undefined : num("mblur", raw.mblur, 0, 4);
  return {
    parallax,
    ...(raw.near === "off" ? { near: false as const } : {}),
    ...(drift ? { drift } : {}),
    ...(dof ? { dof } : {}),
    ...(rackS !== undefined ? { rackS } : {}),
    ...(room ? { room } : {}),
    ...(roomDrift ? { roomDrift } : {}),
    ...(raw.free === "on" ? { free: true as const } : {}),
    ...(mblur ? { mblur } : {}),
  };
}

/** `dof=on`: the room's blur, sigma in px of a 1080-tall frame. */
export const DOF_DEFAULT = 5;

export function cameraEqual(a?: CameraDirective, b?: CameraDirective): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  // one builder makes both (src/camera-moves.ts), so the same camera has its keys in the same order
  return JSON.stringify(a) === JSON.stringify(b);
}

export type ListStyle = "bullet" | "blur" | "check" | "cross";
export type ListLayout = "vertical" | "grid";
export type ListSide = "left" | "right" | "center" | "top";
/** compact = floating card; full = flat panel with the video split off beside it; gradient /
 *  gradient-light = the video shoved to the other side and a gradient fading over its edge, with
 *  the list in the faded area (dark text on the light one). */
export type ListSize = "compact" | "full" | "gradient" | "gradient-light";

export interface Directives {
  camera?: CameraDirective;
  captions?: "on" | "off";
  /** Raw theme name from script (e.g. "corporate"). Used by flatten pass to emit theme changes without resolved values. */
  themeName?: string;
  logo?: string;
  /** the directive as written: the style, then its arguments (`tiktok y=72 font=64`) */
  captionStyle?: string;
  /** Name of the active video source (for multi-camera). */
  active?: string;
  /** Raw `> switch` spec (`fade 300 pip=scale`): the standing camera-switch transition. */
  switch?: string;
}

export interface FaceBounds {
  x: number; // left edge (0-1)
  y: number; // top edge (0-1)
  width: number; // fraction of frame width
  height: number; // fraction of frame height
}

export interface Phrase {
  /** Its paragraph's place among the script's paragraphs (0-based, AST order) */
  row?: number;
  /** The full phrase text (for display/debugging) */
  text: string;
  /** Word-level tokens with timing */
  tokens: Token[];
  /** Timing anchors resolved from bold markers / inline rewrites */
  anchors: Anchor[];
  /** Visual actions bound to anchors */
  actions: Action[];
  /** Block-level directives (camera, layout, etc.) */
  directives: Directives;
  /** Per-directive-key pad offsets in ms, keyed by raw directive name (e.g. "camera", "active"). */
  directivePads?: Record<string, number>;
  /** Start time of the phrase in milliseconds (first token start) */
  startMs: number;
  /** End time of the phrase in milliseconds (last token end) */
  endMs: number;
}

/** Compiler-internal phrase-shaped timeline. Not exported past the flatten pass. */
export interface CompilerTimeline {
  /** Named video sources (name → path). First entry is the default. */
  videos: Record<string, string>;
  /** Total duration in milliseconds */
  durationMs: number;
  /** Ordered list of phrase blocks */
  phrases: Phrase[];
  /** Path to foreground mask video (VP9+alpha, person silhouette) — legacy single mask */
  mask?: string;
  /** Per-video masks (video name → resolved mask). Populated by compiler from rawMasks. */
  masks?: Record<string, VideoMask>;
  /** Raw mask paths from VIDEO declarations (video name → path). Compiler resolves these into masks. */
  rawMasks?: Record<string, string>;
}

// --- Per-video mask types ---

export interface PipBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  cornerRadius: number;
}

/** Resolved mask for a video source. */
export type VideoMask = { type: "video"; src: string } | { type: "clip"; bounds: PipBounds };

// --- Zoom segment types (used by composition and renderer) ---

export interface BreatheSegment {
  type: "breathe";
  startMs: number;
  endMs: number;
  amount: number; // computed breathing amplitude
  periodMs: number; // computed cycle period
  initialPhase: number; // 0-1 cycle fraction, carried from previous
  /** `breathe=off`: no cycle — scale rises from 1 to 1+amount over this span (the whole camera
   *  window, so pieces split around a jump keep their place in the push). */
  push?: {
    startMs: number;
    endMs: number;
    /** the push's easing (CameraDirective.ease); absent = in */
    ease?: CameraEase;
    /** the scale it starts from, when not 1: a pullout, or the way out of a move (docs/parallax.md § Exits) */
    from?: number;
  };
  /** the move with depth (`parallax=`, `dof=`): the person and the room scale apart (docs/parallax.md) */
  depth?: DepthMove;
  /** where the camera window began, for a rack focus timed from it (set with depth) */
  windowStartMs?: number;
  /** a named move's framing (CameraDirective.origin / aim), carried here because the move holds it past its own
   *  window, under the next camera (docs/parallax.md § Exits) */
  origin?: string;
  aim?: true;
}

export interface JumpSegment {
  type: "jump";
  startMs: number;
  endMs: number; // startMs + durationMs
  amount: number;
  holdEndMs?: number; // if set, scale decays from holdEndMs to endMs
}

export type ZoomSegment = BreatheSegment | JumpSegment;

// --- Face detection types ---

export interface FaceBoundsSample {
  timeMs: number;
  faces: FaceBounds[];
  /** After a cut: the stretch of output time [start, end) its piece of the recording plays in. A face is never
   *  looked up, or compared, across the edge of that stretch: on the other side is another take. */
  keepMs?: [number, number];
}

export interface FaceBoundsFile {
  sampleIntervalMs: number;
  samples: FaceBoundsSample[];
}

// --- Flat Timeline (canonical compiler output) ---

/**
 * Flat timeline: the compiler's output as flat lists of tokens, actions, and directive changes.
 * No phrase structure survives — everything is globally timed.
 */
export interface Timeline {
  durationMs: number;
  /** Named video sources (name → path). First entry is the default. */
  videos: Record<string, string>;
  mask?: string;
  /** Per-video masks (video name → resolved mask). */
  masks?: Record<string, VideoMask>;
  tokens: Token[];
  actions: FlatAction[];
  /** End-of-phrase timestamps (ms) — captions must not span these boundaries. */
  phraseBreakMs: number[];
  /** Composition times of the Descript seams (where one kept piece meets the next). */
  seamsMs?: number[];
}

export interface ActionTiming {
  startMs: number;
  endMs?: number;
  dur?: number;
  padStart?: number;
  padEnd?: number;
}

/** Flat action — timing resolved inline, no anchor indirection.
 *  Explicit optional fields for known verb properties give downstream code
 *  `string | undefined` instead of `unknown`. The index signature keeps
 *  extensibility for unknown verbs. */
export type FlatAction = ActionTiming & {
  verb: string;
  // Known verb-specific fields (union of all Action variant fields)
  src?: string;
  text?: string;
  name?: string;
  title?: string;
  pos?: string;
  style?: string;
  icon?: string;
  vol?: number;
  amount?: number;
  preset?: string;
  origin?: string;
  state?: string;
  pip?: string;
  /** PIP corner for `active … pip=… pos=…` (tl|tr|bl|br; default tr). */
  pipPos?: string;
  /** `active … anim=`: this switch's transition, raw `<type>[-<dir>][:<ms>]`. */
  switchAnim?: string;
  /** `active … pip-anim=` / `switch … pip=`: PiP entrance and exit. */
  pipAnim?: PipAnimation;
  /** `switch`: total transition length, centred on the cut. */
  durationMs?: number;
  zoom?: number;
  anim?: ImgAnimation;
  intensity?: number;
  left?: string;
  right?: string;
  heading?: string;
  source?: string;
  colors?: string;
  type?: string;
  bg?: string;
  active?: string;
  reveal?: boolean;
  images?: string[];
  value?: number;
  logo?: string;
  layout?: ListLayout;
  side?: ListSide;
  size?: ListSize;
  // Extensibility: unknown verb fields still pass through
  [key: string]: unknown;
};
