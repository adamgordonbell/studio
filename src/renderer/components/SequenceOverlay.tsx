import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { themeFont } from "../font";
import { useTheme } from "../ThemeContext";
import { SPRING, msToFrame, useTransition } from "../utils";

const WORD_GAP_RATIO = 0.15;

interface SequenceItem {
  text: string;
  revealMs: number;
}

export const SequenceOverlay: React.FC<{
  items: SequenceItem[];
  startMs: number;
  bg?: string;
  durationMs: number;
}> = ({ items, startMs, bg: bgProp, durationMs }) => {
  const { width, height } = useVideoConfig();
  const theme = useTheme();
  // a theme with its own list colour sets the panel too; others keep the original blue
  const bg = bgProp ?? (theme.listBg ? `rgb(${theme.listBg})` : "#2B3A67");
  const fontFamily = themeFont(theme.font);

  // Calculate font size for all items
  const lineText = items.length > 0 ? items.map((i) => i.text).join(" ") : "";
  const textAreaWidth = width * 0.8;
  const gapBudget = items.length > 1 ? items.length * 0.08 : 0;
  const fitted = fitText({
    fontFamily,
    text: lineText || "placeholder",
    withinWidth: textAreaWidth * (1 - gapBudget),
    textTransform: "none",
  });
  const maxFont = height * 0.12;
  const fontSize = Math.min(fitted.fontSize, maxFont);

  const { style } = useTransition(durationMs, {
    enter: "slide-left",
    exit: "fade",
    slideDistance: 40,
  });

  if (items.length === 0) return null;

  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: "100%",
          height: "100%",
          backgroundColor: bg,
          ...style,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          overflow: "hidden",
        }}
      >
        {/* Text content */}
        <div
          style={{
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexWrap: "nowrap",
            fontFamily,
            fontWeight: theme.font === "Inter" ? 600 : 400,
            fontSize,
            color: "white",
            textAlign: "center",
            lineHeight: 1.3,
            padding: "0 60px",
          }}
        >
          {items.map((item, idx) => (
            <SequenceItemToken
              key={`seq-item-${idx}`}
              item={item}
              startMs={startMs}
              nextItem={idx < items.length - 1 ? items[idx + 1] : null}
              fontSize={fontSize}
            />
          ))}
        </div>
      </div>
    </AbsoluteFill>
  );
};

const SequenceItemToken: React.FC<{
  item: SequenceItem;
  startMs: number;
  nextItem: SequenceItem | null;
  fontSize: number;
}> = ({ item, startMs, nextItem, fontSize }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const theme = useTheme();

  const itemStartFrame = msToFrame(item.revealMs - startMs, fps);
  const isRevealed = frame >= itemStartFrame;

  if (!isRevealed) return null;

  const entrance = spring({
    frame: Math.max(0, frame - itemStartFrame),
    fps,
    config: SPRING.tokenReveal,
    durationInFrames: 8,
  });

  // Arrow appears with the NEXT item
  const arrowStartFrame = nextItem ? msToFrame(nextItem.revealMs - startMs, fps) : 0;
  const isArrowRevealed = nextItem ? frame >= arrowStartFrame : false;
  const arrowEntrance = isArrowRevealed
    ? spring({
        frame: Math.max(0, frame - arrowStartFrame),
        fps,
        config: SPRING.tokenReveal,
        durationInFrames: 8,
      })
    : 0;

  return (
    <React.Fragment>
      <span
        style={{
          display: "inline-block",
          opacity: interpolate(entrance, [0, 1], [0, 1]),
          transform: `scale(${interpolate(entrance, [0, 1], [0.5, 1])}) translateY(${interpolate(entrance, [0, 1], [30, 0])}px)`,
          marginRight: fontSize * WORD_GAP_RATIO,
        }}
      >
        {item.text}
      </span>
      {isArrowRevealed && (
        <span
          style={{
            display: "inline-block",
            opacity: interpolate(arrowEntrance, [0, 1], [0, 1]),
            transform: `scale(${interpolate(arrowEntrance, [0, 1], [0.5, 1])}) translateY(${interpolate(arrowEntrance, [0, 1], [30, 0])}px)`,
            marginRight: fontSize * WORD_GAP_RATIO * 2,
            marginLeft: fontSize * WORD_GAP_RATIO * 2,
            color: theme.listBg ? theme.accent : theme.primary,
          }}
        >
          {"\u2192"}
        </span>
      )}
    </React.Fragment>
  );
};
