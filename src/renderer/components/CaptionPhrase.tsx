import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig, Img, staticFile } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { makeTransform, scale as scaleFn, translateY } from "@remotion/animation-utils";
import { fontFamily } from "../font";
import type { CaptionPage } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { frameToMs } from "../utils";
import { regionAt } from "../../regions/regions";
// The page windows, entrance, colours and placement are pure and live in src/compositor/caption.ts (shared with the
// draw-list evaluator, which states the same page as a caption op).
import {
  CAPTION_BADGE_SHADOW,
  CAPTION_CODE_BACKGROUND,
  CAPTION_CODE_FONT,
  CAPTION_EM,
  CAPTION_STYLES,
  EMPHASIS_SCALE,
  captionColors,
  isKeyword,
  keywordScale,
  captionEntrance,
  captionPageWindow,
  captionPlacement,
  captionRegion,
  captionRegionFrame,
  tokenState,
} from "../../compositor/caption";
export { readableOnWhite } from "../../compositor/caption";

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
  /** `keywords=`: the automatic keyword rules; `pop=off`: keywords don't pop */
  keywords?: string[];
  pop?: boolean;
}> = ({
  pages,
  phraseStartMs,
  style: styleName,
  y,
  size,
  width: widthPct,
  region,
  plate: plateName,
  keywords,
  pop,
}) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const theme = useTheme();

  const config = CAPTION_STYLES[styleName];
  if (!config) return null;

  if (!pages || pages.length === 0) return null;
  const phraseTimeMs = frameToMs(frame, fps) + phraseStartMs;
  // a slide region that is on screen holds the captions: centred in it, as wide as it, type no taller than two
  // lines fit; anywhere else (a slide without the region, the camera full frame) they go back to y= or the style's place
  const placementAt = (regionFrame: number) =>
    captionPlacement({
      config,
      width,
      height,
      box: captionRegion(region ? regionAt(region as Record<string, unknown>, regionFrame, fps) : null),
      y,
      size,
      widthPct,
    });

  const colors = captionColors(styleName, plateName, theme.accent);
  const plate = colors.plateBackground;
  const baseColor = colors.base;
  const resolvedActiveColor = colors.active;
  // where the captions have keywords and the spoken word's highlight is the same accent, only keywords wear it
  const quiet = colors.active === colors.accent && pages.some((pg) => pg.tokens.some((t) => isKeyword(t, keywords)));

  return (
    <AbsoluteFill>
      {pages.map((page, pageIdx) => {
        const { startFrame: pageStartFrame, endFrame: pageEndFrame } = captionPageWindow(
          pages,
          pageIdx,
          phraseStartMs,
          fps,
        );

        if (frame < pageStartFrame || frame > pageEndFrame) return null;
        const placement = placementAt(
          captionRegionFrame(frame, { startFrame: pageStartFrame, endFrame: pageEndFrame }, fps),
        );
        const maxWidth = placement.maxWidth;

        // Entrance animation
        const entrance = captionEntrance(config.entrance, frame - pageStartFrame, fps);
        const enterTransform =
          config.entrance === "spring"
            ? makeTransform([scaleFn(entrance.scale), translateY(entrance.translateY)])
            : undefined;
        const enterOpacity = config.entrance === "spring" ? undefined : entrance.opacity;

        const scaledMax = placement.maxFontSize;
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
              // a placed caption is a 300 px box centred on y (or on its slide region); otherwise the style's own
              // place above the bottom edge (captionPlacement)
              top: placement.box.y,
              bottom: undefined,
              left: placement.box.x,
              right: undefined,
              width: placement.box.w,
              height: placement.box.h,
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
                      background: plate,
                      borderRadius: fontSize * CAPTION_EM.plateRadius,
                      padding: `${fontSize * CAPTION_EM.platePadY}px ${fontSize * CAPTION_EM.platePadX}px`,
                    }
                  : {}),
                ...(enterTransform ? { transform: enterTransform } : {}),
              }}
            >
              {page.tokens.map((token, tokenIdx) => {
                const displayText = token.displayText ?? token.text;
                if (displayText === "") return null;

                const state = tokenState(token, phraseTimeMs);
                const isActive = state === "active";
                const isPast = state === "past";

                const visibleBefore = page.tokens.slice(0, tokenIdx).some((t) => (t.displayText ?? t.text) !== "");

                // a keyword (`*star*`, keywords=): the accent throughout, a pop when spoken (no underline)
                const keyword = isKeyword(token, keywords);
                const framesIn = Math.floor(((phraseTimeMs - token.startMs) / 1000) * fps);
                // Emphasis: scale bump when active
                const emphasisScale = keyword
                  ? pop === false
                    ? 1
                    : keywordScale(framesIn, isActive)
                  : token.emphasis && isActive
                    ? EMPHASIS_SCALE
                    : 1;
                const emphasisTransform = emphasisScale !== 1 ? `scale(${emphasisScale})` : undefined;

                // Code: monospace pill
                const codeStyle: React.CSSProperties | undefined = token.code
                  ? {
                      fontFamily: CAPTION_CODE_FONT,
                      fontSize: `${CAPTION_EM.codeFontSize}em`,
                      background: CAPTION_CODE_BACKGROUND,
                      borderRadius: fontSize * CAPTION_EM.codeRadius,
                      padding: `${fontSize * CAPTION_EM.codePadY}px ${fontSize * CAPTION_EM.codePadX}px`,
                      marginInline: fontSize * CAPTION_EM.codeMarginX,
                    }
                  : undefined;

                // Emphasis underline: draws on when active/past
                const showUnderline = !keyword && token.emphasis && (isActive || isPast);

                return (
                  <React.Fragment key={`token-${tokenIdx}`}>
                    {visibleBefore ? " " : ""}
                    {token.badge && (
                      <Img
                        src={staticFile(token.badge)}
                        style={{
                          display: "inline-block",
                          height: fontSize * CAPTION_EM.badgeHeight,
                          width: "auto",
                          verticalAlign: "middle",
                          marginRight: fontSize * CAPTION_EM.badgeMarginRight,
                          filter: CAPTION_BADGE_SHADOW,
                        }}
                      />
                    )}
                    <span
                      style={{
                        color: keyword ? colors.accent : isActive && !quiet ? resolvedActiveColor : baseColor,
                        transition: `all ${config.transitionSpeed} ease-out`,
                        display: "inline-block",
                        transform: emphasisTransform,
                        ...codeStyle,
                      }}
                    >
                      {displayText}
                      {token.emphasis && !keyword && (
                        <span
                          style={{
                            display: "block",
                            height: fontSize * CAPTION_EM.underlineHeight,
                            borderRadius: fontSize * CAPTION_EM.underlineRadius,
                            background: resolvedActiveColor,
                            boxShadow: showUnderline
                              ? `0 0 ${fontSize * CAPTION_EM.underlineGlow}px ${resolvedActiveColor}`
                              : "none",
                            transform: `scaleX(${showUnderline ? 1 : 0})`,
                            transformOrigin: "left",
                            transition: `transform ${config.transitionSpeed} ease-out, box-shadow ${config.transitionSpeed} ease-out`,
                            marginTop: fontSize * CAPTION_EM.underlineMarginTop,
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
