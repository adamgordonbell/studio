import React from "react";
import { useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import type { ListSegment } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { SPRING, frameToMs, msToFrame } from "../utils";
import { themeFont } from "../font";
import { ListIcon } from "./ListIcon";

// Blur transition duration in frames
const BLUR_TRANSITION_FRAMES = 12;

interface ListItemsProps {
  segment: ListSegment;
  startMs: number;
  revealMode: "anchor" | "cascade";
  slideDirection: "left" | "right" | "up";
  itemFontSize?: number;
  itemFontWeight?: number;
  iconSize?: number;
  itemGap?: number;
  renderContent?: "text" | "bar" | "hybrid";
  barHeight?: number;
  panelProgress?: number;
  /** Item text colour (light panels pass a dark one). */
  itemColor?: string;
}

export const ListItems: React.FC<ListItemsProps> = ({
  segment,
  startMs,
  revealMode,
  slideDirection,
  itemFontSize = 28,
  itemFontWeight = 500,
  iconSize = 24,
  itemGap = 18,
  renderContent = "text",
  barHeight = 64,
  panelProgress: panelProgressProp,
  itemColor = "white",
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const theme = useTheme();

  const timeMs = frameToMs(frame, fps) + startMs;
  const isGrid = segment.listLayout === "grid";

  // Compute panel entrance if not provided
  const panelProgress =
    panelProgressProp ??
    spring({
      frame,
      fps,
      config: SPRING.panel,
      durationInFrames: 15,
    });

  const itemElements = segment.items.map((item, i) => {
    const isLastItem = i === segment.items.length - 1;

    // Compute reveal timing based on mode
    let isRevealed: boolean;
    let revealFrame: number;
    if (revealMode === "anchor" && item.revealMs != null) {
      isRevealed = timeMs >= item.revealMs;
      revealFrame = msToFrame(item.revealMs - startMs, fps);
    } else {
      // cascade: staggered based on index
      revealFrame = 10 + i * 3;
      isRevealed = frame >= revealFrame;
    }

    const itemEntrance = isRevealed
      ? spring({
          frame: Math.max(0, frame - revealFrame),
          fps,
          config: SPRING.item,
          durationInFrames: 12,
        })
      : 0;

    // Blur style
    const isBlurStyle = segment.listStyle === "blur";
    const blurAmount =
      isBlurStyle && revealMode === "anchor"
        ? interpolate(isRevealed ? Math.max(0, frame - revealFrame) : 0, [0, BLUR_TRANSITION_FRAMES], [8, 0], {
            extrapolateRight: "clamp",
          })
        : 0;

    // Cross/strike style
    const isCrossStyle = item.icon === "\u274C" || (!item.icon && segment.listStyle === "cross");
    const shouldStrike = revealMode === "anchor" ? isCrossStyle && isRevealed : isCrossStyle && isLastItem;
    const strikeProgress = shouldStrike
      ? interpolate(
          Math.max(0, frame - revealFrame),
          [0, revealMode === "anchor" ? 10 : BLUR_TRANSITION_FRAMES],
          [0, 100],
          { extrapolateRight: "clamp" },
        )
      : 0;

    // Visibility
    const showItem = revealMode === "anchor" ? isBlurStyle || isRevealed : true; // cascade always shows

    if (!showItem) return null;

    // Opacity & slide based on mode
    let opacity: number;
    let slideValue: number;
    if (revealMode === "anchor" && isBlurStyle) {
      opacity = interpolate(panelProgress, [0, 1], [0, 1]);
      slideValue = 0;
    } else if (revealMode === "cascade" && renderContent === "bar") {
      // list-left: slide + icon fade
      opacity = 1;
      slideValue = interpolate(itemEntrance, [0, 1], [-40, 0]);
    } else {
      opacity = interpolate(itemEntrance, [0, 1], [0, 1]);
      const dir = slideDirection === "right" ? 40 : slideDirection === "left" ? -40 : 0;
      slideValue = interpolate(itemEntrance, [0, 1], [dir, 0]);
    }
    const translateY = slideDirection === "up" ? interpolate(itemEntrance, [0, 1], [30, 0]) : 0;

    // Determine content type for this item
    const showAsText = renderContent === "text" || (renderContent === "hybrid" && (isLastItem || isBlurStyle));
    const hybridBlur = renderContent === "hybrid" && isBlurStyle && !isLastItem ? 8 : 0;

    return (
      <div
        key={`item-${i}`}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 32,
          marginBottom: isGrid ? 0 : itemGap,
          opacity,
          transform:
            slideValue !== 0 || translateY !== 0
              ? `translateX(${slideValue}px) translateY(${translateY}px)`
              : undefined,
          filter: blurAmount > 0 ? `blur(${blurAmount}px)` : undefined,
        }}
      >
        {/* Icon */}
        <div
          style={{
            flexShrink: 0,
            opacity: renderContent === "bar" ? interpolate(itemEntrance, [0, 1], [0, 1]) : undefined,
            transform:
              isBlurStyle && revealMode === "anchor"
                ? undefined
                : `scale(${interpolate(itemEntrance, [0, 1], [0.5, 1])})`,
          }}
        >
          <ListIcon
            style={segment.listStyle}
            icon={item.icon}
            size={iconSize}
            accentColor={theme.accent}
            secondaryColor={theme.secondary}
          />
        </div>

        {/* Content */}
        {showAsText ? (
          <div
            style={{
              fontFamily: themeFont(theme.font),
              fontWeight: itemFontWeight,
              fontSize: itemFontSize,
              color: itemColor,
              lineHeight: renderContent === "hybrid" ? 1.2 : 1.35,
              flex: 1,
              textDecoration: strikeProgress > 0 ? "line-through" : "none",
              textDecorationColor: "rgba(255,255,255,0.6)",
              filter: hybridBlur > 0 ? `blur(${hybridBlur}px)` : undefined,
              opacity: renderContent === "hybrid" ? interpolate(itemEntrance, [0, 1], [0, 1]) : undefined,
              textShadow: renderContent === "hybrid" ? "0 2px 8px rgba(0,0,0,0.4)" : undefined,
            }}
          >
            {item.text}
          </div>
        ) : (
          <div
            style={{
              flex: 1,
              height: barHeight,
              background: renderContent === "hybrid" ? "rgba(74, 95, 143, 0.8)" : "rgba(255, 255, 255, 0.15)",
              borderRadius: 8,
              filter: "blur(4px)",
              opacity: interpolate(itemEntrance, [0, 1], [0, renderContent === "hybrid" ? 0.9 : 0.8]),
              boxShadow: renderContent === "hybrid" ? "inset 0 0 0 2px rgba(255, 255, 255, 0.15)" : undefined,
            }}
          />
        )}
      </div>
    );
  });

  if (isGrid) {
    return <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: itemGap }}>{itemElements}</div>;
  }

  return <>{itemElements}</>;
};
