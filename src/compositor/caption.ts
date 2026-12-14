// A caption page's numbers at a frame: which pages are up, the entrance, the colours, the box the text is centred
// in and the largest type size. Lifted out of src/renderer/components/CaptionPhrase.tsx, which lays them out as
// CSS; the draw-list evaluator turns them into caption ops (./types.ts CaptionOp). What is not here is the text
// layout itself (the fit of the longest word, the wrap): that needs the font, and belongs to whoever draws.

import type { CaptionPage, Token } from "../types/timeline";
import type { RegionBox } from "../regions/regions";
import { msToFrame } from "./frames";
import { SPRING } from "../planner/policy";
import { spring } from "./spring";

export interface CaptionStyleConfig {
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  strokeRatio?: number;
  textShadow?: string;
  baseColor: string;
  activeColor: string;
  entrance: "spring" | "fade";
  transitionSpeed: string;
  /** Distance from the bottom edge on wide frames (default 275). */
  bottom?: number;
  /** Max caption width as a fraction of frame width (default 0.85). */
  maxWidthRatio?: number;
}

export const CAPTION_STYLES: Record<string, CaptionStyleConfig> = {
  tiktok: {
    fontSize: 120,
    fontWeight: 900,
    lineHeight: 1.2,
    strokeRatio: 0.18,
    baseColor: "white",
    activeColor: "accent",
    entrance: "spring",
    transitionSpeed: "0.08s",
  },
  clean: {
    fontSize: 100,
    fontWeight: 600,
    lineHeight: 1.3,
    textShadow: "0 2px 8px rgba(0, 0, 0, 0.8)",
    baseColor: "rgba(255, 255, 255, 0.6)",
    activeColor: "white",
    entrance: "fade",
    transitionSpeed: "0.15s",
  },
  /** Small broadcast-style subtitles near the bottom edge; pair with pos=top on titles/name cards. */
  subtitle: {
    fontSize: 56,
    fontWeight: 700,
    lineHeight: 1.25,
    strokeRatio: 0.12,
    baseColor: "white",
    activeColor: "accent",
    entrance: "fade",
    transitionSpeed: "0.1s",
    bottom: 70,
    maxWidthRatio: 0.7,
  },
};

export const MAX_WIDTH_RATIO = 0.85;

/** `caption-style … plate=`: a rounded box behind each page, sized to the page's text (not the frame's width), so the
 *  captions read over live content: a slide or a recording running to the bottom edge. The plate replaces the stroke
 *  and shadow, which only fight it. Light flips the type to dark; the spoken word keeps the accent, darkened on light
 *  until it reads against white (a brand's pale accent nearly vanishes there), and clean's white active word goes
 *  black. */
export const PLATES = {
  dark: {
    background: "rgba(10, 10, 14, 0.8)",
    base: "white",
    cleanBase: "rgba(255, 255, 255, 0.65)",
    cleanActive: "white",
  },
  light: {
    background: "rgba(255, 255, 255, 0.88)",
    base: "#111",
    cleanBase: "rgba(0, 0, 0, 0.5)",
    cleanActive: "#000",
  },
} as const;

/** The plate's box around the text block, the code pill, the emphasis underline and the badge, as multiples of the
 *  font size (CaptionPhrase's CSS and the CaptionOp's documentation both read these). */
export const CAPTION_EM = {
  plateRadius: 0.28,
  platePadY: 0.24,
  platePadX: 0.42,
  codeFontSize: 0.88,
  codeRadius: 0.15,
  codePadY: 0.04,
  codePadX: 0.12,
  codeMarginX: 0.02,
  underlineHeight: 0.1,
  underlineRadius: 0.05,
  underlineGlow: 0.08,
  underlineMarginTop: 0.01,
  badgeHeight: 2.5,
  badgeMarginRight: 0.1,
} as const;
export const CAPTION_CODE_FONT = "'JetBrains Mono', 'SF Mono', 'Fira Code', monospace";
export const CAPTION_CODE_BACKGROUND = "rgba(255, 255, 255, 0.12)";
export const CAPTION_BADGE_SHADOW = "drop-shadow(0 2px 6px rgba(0, 0, 0, 0.5))";
/** An emphasised word's scale while it is spoken. */
export const EMPHASIS_SCALE = 1.08;

/** A keyword's pop when it is spoken: up to 1 + `peak` over its first frames, settling to 1 + `hold` while it is
 *  spoken, then back to its size. */
export const KEYWORD_POP = { peak: 0.14, rise: 2, settle: 4, hold: 0.06 };

/** A keyword's scale `framesIn` frames after it starts being spoken (negative: not yet). */
export function keywordScale(framesIn: number, spoken: boolean): number {
  if (!spoken || framesIn < 0) return 1;
  const { peak, rise, settle, hold } = KEYWORD_POP;
  if (framesIn < rise) return 1 + peak * ((framesIn + 1) / (rise + 1));
  const t = Math.min(1, (framesIn - rise) / settle);
  return 1 + peak + (hold - peak) * t * t * (3 - 2 * t);
}

/** Whether a token is a keyword under a caption entry's rules: `*star*` in the script, or a keywords= rule. */
export function isKeyword(token: Token, rules: readonly string[] | undefined): boolean {
  if (token.keyword) return true;
  if (!rules?.length) return false;
  if (rules.includes("bold") && token.emphasis) return true;
  return rules.includes("numbers") && /\d/.test(token.displayText ?? token.text);
}

/** The caption box's height: the text block is centred in it (and may run past it). */
export const BOX_HEIGHT = 300;

/** The bundled Montserrat files by weight (src/renderer/font.ts loads these), as paths in the Studio repo. */
export const CAPTION_FONT_FILES: Record<number, string> = {
  400: "src/renderer/fonts/Montserrat-Regular.ttf",
  500: "src/renderer/fonts/Montserrat-Medium.ttf",
  600: "src/renderer/fonts/Montserrat-SemiBold.ttf",
  700: "src/renderer/fonts/Montserrat-Bold.ttf",
  900: "src/renderer/fonts/Montserrat-Black.ttf",
};
/** fitText is not told the weight, so the longest word is measured in the regular weight (and the type is then
 *  set in the style's own). */
export const CAPTION_FIT_WEIGHT = 400;

/** A colour darkened toward black until it has at least 4.5:1 contrast with white (WCAG AA), or the dark text
 *  colour when it cannot be read as #rgb / #rrggbb / rgb(). */
export function readableOnWhite(color: string): string {
  let rgb: number[] | undefined;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (c) => c + c) : hex[1];
    rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  } else {
    const m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(color);
    if (m) rgb = [m[1], m[2], m[3]].map(Number);
  }
  if (!rgb) return PLATES.light.base;
  const lum = (c: number[]) =>
    c
      .map((v) => v / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  let c = rgb;
  for (let k = 1; k > 0 && 1.05 / (lum(c) + 0.05) < 4.5; k -= 0.05) c = rgb.map((v) => Math.round(v * k));
  return `rgb(${c.join(", ")})`;
}

/** The frames (of the caption entry) a page is up: from its own start through the next page's start, both ends
 *  included, so on the frame a page starts the one before it is still up under it. */
export function captionPageWindow(
  pages: CaptionPage[],
  pageIdx: number,
  phraseStartMs: number,
  fps: number,
): { startFrame: number; endFrame: number } {
  const page = pages[pageIdx];
  const next = pages[pageIdx + 1];
  return {
    startFrame: msToFrame(page.startMs - phraseStartMs, fps),
    endFrame: msToFrame((next ? next.startMs : page.endMs) - phraseStartMs, fps),
  };
}

/** A page's entrance `framesIn` frames after it starts: a pop (scale and rise, on a spring) or a 4-frame fade. */
export function captionEntrance(
  entrance: "spring" | "fade",
  framesIn: number,
  fps: number,
): { opacity: number; scale: number; translateY: number } {
  if (entrance === "spring") {
    const enter = spring({ frame: framesIn, fps, config: SPRING.captionPop, durationInFrames: 5 });
    return { opacity: 1, scale: 0.8 + 0.2 * enter, translateY: 50 - 50 * enter };
  }
  return { opacity: Math.min(1, framesIn / 4), scale: 1, translateY: 0 };
}

/** The type's colours: the style's, flipped by a plate, with the theme's accent for the spoken word (and for
 *  keywords, `accent`, made readable on a light plate). */
export function captionColors(
  styleName: string,
  plateName: "dark" | "light" | undefined,
  themeAccent: string,
): { base: string; active: string; accent: string; plateBackground?: string } {
  const config = CAPTION_STYLES[styleName];
  const plate = plateName ? PLATES[plateName] : undefined;
  const isClean = styleName === "clean";
  const base = plate ? (isClean ? plate.cleanBase : plate.base) : config.baseColor;
  const activeColor = plate && isClean ? plate.cleanActive : config.activeColor;
  const accent = plateName === "light" ? readableOnWhite(themeAccent) : themeAccent;
  return {
    base,
    active: activeColor === "accent" ? accent : activeColor,
    accent,
    ...(plate ? { plateBackground: plate.background } : {}),
  };
}

/** How long a page that has just started looks ahead for its slide region. A slide's fade moves the captions'
 *  region about midway (a 0.5 s fade's switch lands 250 ms after the click): a page starting in that time fades in
 *  where the region ends up, not in the old one for a few frames and then in the new one. */
export const PAGE_SETTLE_MS = 300;

/** The entry frame whose region holds a page at entry frame `frame`: in its first PAGE_SETTLE_MS, the frame that
 *  long after its start (not past its end); after that, `frame` itself, so a cut away from the deck still moves it. */
export function captionRegionFrame(frame: number, win: { startFrame: number; endFrame: number }, fps: number): number {
  const settled = Math.min(win.startFrame + msToFrame(PAGE_SETTLE_MS, fps), win.endFrame);
  return frame < settled ? settled : frame;
}

/** The slide region holding the captions this frame: only one that is more there than not. */
export function captionRegion(shown: RegionBox | null): RegionBox | null {
  return shown && shown.o > 0.5 ? shown : null;
}

export interface CaptionPlacement {
  /** the caption box (the text block is centred in it), layout px */
  box: { x: number; y: number; w: number; h: number };
  /** widest the text may run */
  maxWidth: number;
  /** largest type size (the longest word's fit may make it smaller) */
  maxFontSize: number;
}

/**
 * Where a caption page sits and how big its type may be. A slide region that is on screen holds the captions:
 * centred in it, as wide as it, type no taller than two lines fit. Anywhere else they are a BOX_HEIGHT box centred
 * on `y` (percent of the frame's height), or at the style's own place above the bottom edge.
 */
export function captionPlacement(o: {
  config: CaptionStyleConfig;
  width: number;
  height: number;
  box: RegionBox | null;
  y?: number;
  size?: number;
  widthPct?: number;
}): CaptionPlacement {
  const { config, width, height, box } = o;
  const maxWidth = box
    ? box.w * width
    : width * (o.widthPct !== undefined ? o.widthPct / 100 : (config.maxWidthRatio ?? MAX_WIDTH_RATIO));
  const maxFontSize = Math.min(
    o.size ?? Math.min(config.fontSize, width * 0.12),
    box ? (box.h * height) / (2 * config.lineHeight) : Infinity,
  );
  const top = box
    ? Math.round((box.y + box.h / 2) * height) - BOX_HEIGHT / 2
    : o.y !== undefined
      ? Math.round((height * o.y) / 100) - BOX_HEIGHT / 2
      : height - (width < 800 ? Math.round(height * 0.12) : (config.bottom ?? 275)) - BOX_HEIGHT;
  return {
    box: box
      ? { x: Math.round(box.x * width), y: top, w: Math.round(box.w * width), h: BOX_HEIGHT }
      : { x: 0, y: top, w: width, h: BOX_HEIGHT },
    maxWidth,
    maxFontSize,
  };
}

/** Whether a token is being spoken, or has been, at `phraseTimeMs` (composition ms). */
export function tokenState(token: Token, phraseTimeMs: number): "upcoming" | "active" | "past" {
  if (phraseTimeMs >= token.endMs) return "past";
  return phraseTimeMs >= token.startMs ? "active" : "upcoming";
}

/** A CSS `text-shadow: dx dy blur colour` as numbers. */
export function parseTextShadow(s: string): { dx: number; dy: number; blur: number; color: string } {
  const m = /^\s*(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(.+)$/.exec(s);
  if (!m) throw new Error(`text-shadow "${s}": expected "dx dy blur colour"`);
  return { dx: Number(m[1]), dy: Number(m[2]), blur: Number(m[3]), color: m[4].trim() };
}
