import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig, spring, interpolate, Img, staticFile } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { makeTransform, scale as scaleFn, translateY } from "@remotion/animation-utils";
import { fontFamily } from "../font";
import type { CaptionPage } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { SPRING, msToFrame, frameToMs } from "../utils";
import { regionAt, type RegionBox } from "../../regions/regions";

interface CaptionStyleConfig {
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

const CAPTION_STYLES: Record<string, CaptionStyleConfig> = {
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

const MAX_WIDTH_RATIO = 0.85;

/** `caption-style … plate=`: a rounded box behind each page, sized to the page's text (not the frame's width), so the
 *  captions read over live content: a slide or a recording running to the bottom edge. The plate replaces the stroke
 *  and shadow, which only fight it. Light flips the type to dark; the spoken word keeps the accent, darkened on light
 *  until it reads against white (a brand's pale accent nearly vanishes there), and clean's white active word goes
 *  black. */
const PLATES = {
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
const BOX_HEIGHT = 300;

export const CaptionPhrase: React.FC<{
  pages: CaptionPage[];
  phraseStartMs: number;
  style: string;
  /** centre of the caption box, percent of the frame's height from the top (the script's `caption-style … y=`) */
  y?: number;
  /** largest type size, px (`font=`) */
  size?: number;
  /** widest a caption may run, percent of the frame's width (`width=`) */
  width?: number;
  /** `pos=region:<id>`: the region's keys (attachRegions); while the slide shows the region, the captions sit in it */
  region?: { regionKeys?: unknown; regionFromMs?: number };
  /** `plate=`: a box behind each page */
  plate?: "dark" | "light";
}> = ({ pages, phraseStartMs, style: styleName, y, size, width: widthPct, region, plate: plateName }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const theme = useTheme();

  const config = CAPTION_STYLES[styleName];
  if (!config) return null;

  if (!pages || pages.length === 0) return null;
  const phraseTimeMs = frameToMs(frame, fps) + phraseStartMs;
  // a slide region that is on screen holds the captions: centred in it, as wide as it, type no taller than two
  // lines fit; anywhere else (a slide without the region, the camera full frame) they go back to y= or the style's place
  const shown = region ? regionAt(region as Record<string, unknown>, frame, fps) : null;
  const box: RegionBox | null = shown && shown.o > 0.5 ? shown : null;
  const maxWidth = box
    ? box.w * width
    : width * (widthPct !== undefined ? widthPct / 100 : (config.maxWidthRatio ?? MAX_WIDTH_RATIO));

  const plate = plateName ? PLATES[plateName] : undefined;
  const isClean = styleName === "clean";
  const baseColor = plate ? (isClean ? plate.cleanBase : plate.base) : config.baseColor;
  const activeColor = plate && isClean ? plate.cleanActive : config.activeColor;
  const accent = plateName === "light" ? readableOnWhite(theme.accent) : theme.accent;
  const resolvedActiveColor = activeColor === "accent" ? accent : activeColor;

  return (
    <AbsoluteFill>
      {pages.map((page, pageIdx) => {
        const pageStartFrame = msToFrame(page.startMs - phraseStartMs, fps);
        const nextPage = pages[pageIdx + 1];
        const pageEndMs = nextPage ? nextPage.startMs : page.endMs;
        const pageEndFrame = msToFrame(pageEndMs - phraseStartMs, fps);

        if (frame < pageStartFrame || frame > pageEndFrame) return null;

        // Entrance animation
        let enterTransform: string | undefined;
        let enterOpacity: number | undefined;
        if (config.entrance === "spring") {
          const enter = spring({
            frame: frame - pageStartFrame,
            fps,
            config: SPRING.captionPop,
            durationInFrames: 5,
          });
          enterTransform = makeTransform([
            scaleFn(interpolate(enter, [0, 1], [0.8, 1])),
            translateY(interpolate(enter, [0, 1], [50, 0])),
          ]);
        } else {
          const enterProgress = Math.min(1, (frame - pageStartFrame) / 4);
          enterOpacity = interpolate(enterProgress, [0, 1], [0, 1]);
        }

        const scaledMax = Math.min(
          size ?? Math.min(config.fontSize, width * 0.12),
          box ? (box.h * height) / (2 * config.lineHeight) : Infinity,
        );
        const wordFit = fitText({
          fontFamily,
          text: page.longestWordText,
          withinWidth: maxWidth,
          textTransform: "none",
        });
        const fontSize = Math.min(scaledMax, wordFit.fontSize);
        const strokeWidth = config.strokeRatio && !plate ? Math.round(fontSize * config.strokeRatio) : undefined;

        return (
          <AbsoluteFill
            key={`page-${pageIdx}`}
            style={{
              justifyContent: "center",
              alignItems: "center",
              // a placed caption is a 300 px box centred on y; otherwise the style's own place above the bottom edge
              top: box
                ? Math.round((box.y + box.h / 2) * height) - BOX_HEIGHT / 2
                : y !== undefined
                  ? Math.round((height * y) / 100) - BOX_HEIGHT / 2
                  : undefined,
              bottom:
                box || y !== undefined ? undefined : width < 800 ? Math.round(height * 0.12) : (config.bottom ?? 275),
              height: BOX_HEIGHT,
              ...(box ? { left: Math.round(box.x * width), width: Math.round(box.w * width), right: undefined } : {}),
              ...(enterOpacity != null ? { opacity: enterOpacity } : {}),
            }}
          >
            <div
              style={{
                fontSize,
                maxWidth,
                textAlign: "center",
                lineHeight: config.lineHeight,
                color: baseColor,
                fontFamily,
                fontWeight: config.fontWeight,
                textTransform: "none",
                ...(strokeWidth != null ? { WebkitTextStroke: `${strokeWidth}px black`, paintOrder: "stroke" } : {}),
                ...(config.textShadow && !plate ? { textShadow: config.textShadow } : {}),
                ...(plate
                  ? {
                      background: plate.background,
                      borderRadius: fontSize * 0.28,
                      padding: `${fontSize * 0.24}px ${fontSize * 0.42}px`,
                    }
                  : {}),
                ...(enterTransform ? { transform: enterTransform } : {}),
              }}
            >
              {page.tokens.map((token, tokenIdx) => {
                const displayText = token.displayText ?? token.text;
                if (displayText === "") return null;

                const isActive = phraseTimeMs >= token.startMs && phraseTimeMs < token.endMs;
                const isPast = phraseTimeMs >= token.endMs;

                const visibleBefore = page.tokens.slice(0, tokenIdx).some((t) => (t.displayText ?? t.text) !== "");

                // Emphasis: scale bump when active
                const emphasisScale = token.emphasis && isActive ? 1.08 : 1;
                const emphasisTransform = emphasisScale !== 1 ? `scale(${emphasisScale})` : undefined;

                // Code: monospace pill
                const codeStyle: React.CSSProperties | undefined = token.code
                  ? {
                      fontFamily: "'JetBrains Mono', 'SF Mono', 'Fira Code', monospace",
                      fontSize: "0.88em",
                      background: "rgba(255, 255, 255, 0.12)",
                      borderRadius: fontSize * 0.15,
                      padding: `${fontSize * 0.04}px ${fontSize * 0.12}px`,
                      marginInline: fontSize * 0.02,
                    }
                  : undefined;

                // Emphasis underline: draws on when active/past
                const showUnderline = token.emphasis && (isActive || isPast);

                return (
                  <React.Fragment key={`token-${tokenIdx}`}>
                    {visibleBefore ? " " : ""}
                    {token.badge && (
                      <Img
                        src={staticFile(token.badge)}
                        style={{
                          display: "inline-block",
                          height: fontSize * 2.5,
                          width: "auto",
                          verticalAlign: "middle",
                          marginRight: fontSize * 0.1,
                          filter: "drop-shadow(0 2px 6px rgba(0, 0, 0, 0.5))",
                        }}
                      />
                    )}
                    <span
                      style={{
                        color: isActive ? resolvedActiveColor : baseColor,
                        transition: `all ${config.transitionSpeed} ease-out`,
                        display: "inline-block",
                        transform: emphasisTransform,
                        ...codeStyle,
                      }}
                    >
                      {displayText}
                      {token.emphasis && (
                        <span
                          style={{
                            display: "block",
                            height: fontSize * 0.1,
                            borderRadius: fontSize * 0.05,
                            background: resolvedActiveColor,
                            boxShadow: showUnderline ? `0 0 ${fontSize * 0.08}px ${resolvedActiveColor}` : "none",
                            transform: `scaleX(${showUnderline ? 1 : 0})`,
                            transformOrigin: "left",
                            transition: `transform ${config.transitionSpeed} ease-out, box-shadow ${config.transitionSpeed} ease-out`,
                            marginTop: fontSize * 0.01,
                          }}
                        />
                      )}
                    </span>
                  </React.Fragment>
                );
              })}
            </div>
          </AbsoluteFill>
        );
      })}
    </AbsoluteFill>
  );
};
