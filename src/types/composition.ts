/**
 * Composition types — planner output, renderer input.
 *
 * A composition is a self-contained description of a video as a stack of
 * timed layers, like an After Effects project file. The renderer just plays it.
 */

import type {
  CaptionPage,
  FaceBounds,
  ZoomSegment,
  CameraDirective,
  PipBounds,
  Theme,
  PipAnimation,
  SwitchType,
  SwitchDir,
} from "./timeline";

/**
 * Opaque composition-time → source-time lookup for a video path.
 * Today this handles cuts (dropped ranges shift source time).
 * The same interface would handle video offsets or other time-domain mappings.
 */
export type SourceTimeLookup = (src: string, compositionMs: number) => number;

// --- Composition ---

export interface Composition {
  name?: string;
  durationMs: number;
  width: number;
  height: number;
  /** `OUTPUT 4k` → 2: Remotion renders the width×height layout at this multiple (`--scale`). Absent = 1. */
  renderScale?: number;
  theme: Theme;
  layers: Layer[];
  /** The font files the text is drawn in (docs/fonts.md, src/fonts.ts): compile writes them; absent in a
   *  composition from before, which the renderers read as Studio's defaults. */
  fonts?: FontFile[];
  /** Families searched, in order, for a character the text's own font lacks. No system font is ever asked. */
  fontFallback?: string[];
}

/** One font file. `path` is relative to the project (the public dir), or `studio:<file>` for one of Studio's
 *  bundled files (src/renderer/fonts/<file>). */
export interface FontFile {
  family: string;
  weight: number;
  style: "normal" | "italic";
  path: string;
  sha256: string;
}

// --- Layers ---

export interface Layer {
  name: string;
  zIndex: number;
  entries: LayerEntry[];
  continuous?: boolean;
}

export interface EntryTiming {
  startMs: number;
  endMs: number;
}

// --- Structural entries (typed — cross-layer implications) ---

type StructuralEntry =
  | (EntryTiming & { component: "video"; props: VideoProps })
  | (EntryTiming & { component: "audio"; props: AudioProps })
  | (EntryTiming & { component: "caption"; props: CaptionProps })
  | (EntryTiming & { component: "mask"; props: MaskProps });

// --- Overlay entries (generic — self-contained) ---

export interface OverlayEntry extends EntryTiming {
  component: string;
  props: Record<string, unknown>;
  /** Pre-computed layout claim: how this overlay affects the video split. */
  layoutClaim?: VideoSplitLayout;
}

export type LayerEntry = StructuralEntry | OverlayEntry;

// --- Structural prop shapes ---

export interface VideoProps {
  src: string;
  layout: "full" | VideoSplitLayout;
  /** Full zoom segments for this entry's time window (breathe + jump). Used by scaleAt(). */
  zoomSegments?: ZoomSegment[];
  /** Descript seams (composition ms), for the theme's seam punch. */
  seamsMs?: number[];
  /** Static camera zoom and origin from directive. */
  camera?: CameraDirective;
  faceBounds?: FaceBounds;
  /** Full frame only: the part of the recording's width a narrower frame shows (stampCoverFrac in src/pipeline.ts). */
  coverFrac?: number;
  pipSrc?: string;
  pipFaceBounds?: FaceBounds;
  /** PIP corner (tl|tr|bl|br); undefined = top-right. */
  pipPos?: string;
  sourceStartMs?: number;
  /** Set on the entry whose source differs from the one before it, when the switch is not a cut:
   *  the transition runs from startMs − durationMs/2 to startMs + durationMs/2. */
  enter?: SwitchEnter;
}

/** A camera-switch transition into a video entry. */
export interface SwitchEnter {
  type: Exclude<SwitchType, "cut">;
  durationMs: number;
  /** Direction the incoming shot moves (push, slide). */
  dir?: SwitchDir;
  /** false: no motion blur on the moving frames (`> switch … blur=off`). */
  blur?: boolean;
  /** whip, zoom: the brightness bump's peak, 0..1 (absent: the type's default). */
  flash?: number;
  /** The handle: how much source runs before this entry's start inside the kept range it starts in
   *  (cuts=/edits=). The incoming half of the transition shows at most this much; unset = unbounded. */
  handleMs?: number;
}

/** A PiP entrance or exit animation, stamped only where the PiP really appears or disappears. */
export interface PipTransition {
  type: Exclude<PipAnimation, "none">;
  durationMs: number;
  /** false: no motion blur while it moves (`> switch … blur=off`). */
  blur?: boolean;
}

export type VideoSplitLayout =
  /** coveredFrac: how much of the frame an overlay covers at the video's inner edge (a gradient
   *  panel's fade); the face is centered in what's left clear. */
  { side: "left" | "right"; widthFrac: number; coveredFrac?: number } | { side: "top" | "bottom"; heightFrac: number };

export interface AudioProps {
  src: string;
  sourceStartMs?: number;
  volume?: number;
  /** The file's channel count, from the compile's ffprobe (stampAudioChannels in src/pipeline.ts). */
  channels?: number;
}

export interface CaptionProps {
  pages: CaptionPage[];
  style: "tiktok" | "clean" | "subtitle";
  /** centre of the caption box, percent of the frame's height from the top */
  y?: number;
  /** largest type size, px */
  size?: number;
  /** widest a caption may run, percent of the frame's width */
  width?: number;
  /** region:<id>: placed in that slide region while it is on screen (attachRegions gives regionKeys), else at y */
  pos?: string;
  /** a rounded box behind each page, sized to its text: dark (white type) or light (dark type) */
  plate?: "dark" | "light";
  /** keywords= rules: which words are keywords besides `*star*` ones (bold, numbers) */
  keywords?: ("bold" | "numbers")[];
  /** pop=off: keywords keep their colour but don't pop when spoken */
  pop?: boolean;
  regionKeys?: unknown;
  regionFromMs?: number;
}

export interface MaskProps {
  src: string;
  logo?: string;
  startMs?: number;
  /** When set, render src video clipped to this rounded rect instead of using VP9+alpha. */
  clipRect?: PipBounds;
}
