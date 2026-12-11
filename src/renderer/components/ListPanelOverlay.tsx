import React from "react";
import { AbsoluteFill, interpolate, useVideoConfig } from "remotion";
import { fontFamily, themeFont } from "../font";
import type { ListSegment } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { usePanelTransition, usePanelVelocity } from "../utils";
import { useMotionBlur } from "../motion-blur";
import { PanelOverlay } from "./PanelOverlay";
import { ListItems } from "./ListItems";

// --- Full-size panel (full-height, covers ~60% of screen) ---

const FULL_PANEL_WIDTH_PERCENT = 60;
const FULL_PANEL_PADDING = 80;
const FULL_TITLE_SIZE = 48;

const FullSizePanel: React.FC<{ segment: ListSegment; motion: PanelMotion; side: "left" | "right" }> = ({
  segment,
  motion,
  side,
}) => {
  const { width, height } = useVideoConfig();
  const theme = useTheme();
  const panelWidth = (width * FULL_PANEL_WIDTH_PERCENT) / 100;
  const { panelProgress } = motion;
  const blur = useMotionBlur({ dx: motion.velocity * panelWidth, dy: 0 }, motion.blur);

  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          [side]: 0,
          top: 0,
          width: panelWidth,
          height: height,
          background: theme.panelBg,
          backdropFilter: "blur(10px)",
          padding: FULL_PANEL_PADDING,
          opacity: interpolate(panelProgress, [0, 0.3, 1], [0, 1, 1]),
          transform: `translateX(${interpolate(panelProgress, [0, 1], [side === "left" ? -panelWidth : panelWidth, 0])}px)`,
          boxShadow: side === "left" ? "4px 0 40px rgba(0, 0, 0, 0.4)" : "-4px 0 40px rgba(0, 0, 0, 0.4)",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          ...blur.style,
        }}
      >
        {blur.defs}
        <div
          style={{
            fontFamily: themeFont(theme.font),
            fontWeight: 900,
            fontSize: FULL_TITLE_SIZE,
            color: "white",
            marginBottom: FULL_PANEL_PADDING,
            lineHeight: 1.2,
            whiteSpace: "normal",
          }}
        >
          {segment.title}
        </div>
        <ListItems
          segment={segment}
          startMs={segment.panelStartMs}
          revealMode="anchor"
          slideDirection={side}
          itemFontSize={48}
          itemFontWeight={600}
          iconSize={40}
          itemGap={36}
          panelProgress={panelProgress}
        />
      </div>
    </AbsoluteFill>
  );
};

// --- Gradient panel (video shoved aside, a gradient fading over its edge, list in the faded area) ---

// The video keeps 66% of the frame (groups.ts listPanelSplit), so a 52% panel with an 18% fade
// turns solid exactly at the video's edge: the gradient darkens the video, nothing shows through.
const GRADIENT_PANEL_WIDTH_PERCENT = 52;
const GRADIENT_FADE_PERCENT = 18;
const GRADIENT_TITLE_SIZE = 52;
const GRADIENT_SLIDE_PX = 80;

const GradientPanel: React.FC<{
  segment: ListSegment;
  motion: PanelMotion;
  side: "left" | "right";
  tone: "dark" | "light";
}> = ({ segment, motion, side, tone }) => {
  const { width, height } = useVideoConfig();
  const { panelProgress } = motion;
  const blur = useMotionBlur({ dx: motion.velocity * GRADIENT_SLIDE_PX, dy: 0 }, motion.blur);
  const panelWidth = (width * GRADIENT_PANEL_WIDTH_PERCENT) / 100;
  const fadeWidth = Math.round((width * GRADIENT_FADE_PERCENT) / 100);
  const theme = useTheme();
  const rgb = tone === "dark" ? (theme.listBg ?? "14, 20, 36") : "244, 246, 250";
  const text = tone === "dark" ? "white" : "#0f172a";
  // The gradient runs from over the video (clear) to fully opaque at the video's edge. Opaque, not
  // nearly: past the edge the panel sits over the background instead of the video, and any
  // show-through leaves a line there. Eased (smoothstep) so it creeps up on solid rather than
  // meeting it at a visible corner.
  const toward = side === "right" ? "to right" : "to left";
  const stops = [0, 0.2, 0.4, 0.6, 0.8, 1].map((t) => {
    const a = t * t * (3 - 2 * t);
    return `rgba(${rgb}, ${a.toFixed(3)}) ${Math.round(t * fadeWidth)}px`;
  });
  const gradient = `linear-gradient(${toward}, ${stops.join(", ")}, rgb(${rgb}) 100%)`;
  const contentInset = fadeWidth + 24;

  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          [side]: 0,
          top: 0,
          width: panelWidth,
          height,
          background: gradient,
          opacity: interpolate(panelProgress, [0, 0.4, 1], [0, 1, 1]),
          transform: `translateX(${interpolate(panelProgress, [0, 1], [side === "left" ? -GRADIENT_SLIDE_PX : GRADIENT_SLIDE_PX, 0])}px)`,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          boxSizing: "border-box",
          paddingTop: 80,
          paddingBottom: 80,
          ...(side === "right"
            ? { paddingLeft: contentInset, paddingRight: 72 }
            : { paddingLeft: 72, paddingRight: contentInset }),
          ...blur.style,
        }}
      >
        {blur.defs}
        <div
          style={{
            fontFamily: themeFont(theme.font),
            fontWeight: theme.font === "Inter" ? 700 : 900,
            letterSpacing: theme.font === "Inter" ? "-0.02em" : undefined,
            fontSize: GRADIENT_TITLE_SIZE,
            color: text,
            marginBottom: 56,
            lineHeight: 1.15,
            whiteSpace: "normal",
          }}
        >
          {segment.title}
        </div>
        <ListItems
          segment={segment}
          startMs={segment.panelStartMs}
          revealMode="anchor"
          slideDirection={side}
          itemFontSize={44}
          itemFontWeight={600}
          iconSize={36}
          itemGap={32}
          itemColor={text}
          panelProgress={panelProgress}
        />
      </div>
    </AbsoluteFill>
  );
};

// --- Compact panel (floating card) ---

const COMPACT_PANEL_WIDTH = 540;
const COMPACT_TITLE_SIZE = 36;
const COMPACT_PANEL_PADDING = 28;

const CompactPanel: React.FC<{ segment: ListSegment; motion: PanelMotion; side: "left" | "right" }> = ({
  segment,
  motion,
  side,
}) => {
  const { panelProgress } = motion;
  return (
    <AbsoluteFill>
      <PanelOverlay
        side={side}
        width={COMPACT_PANEL_WIDTH}
        panelProgress={panelProgress}
        panelVelocity={motion.blur ? motion.velocity : 0}
      >
        <div
          style={{
            fontFamily,
            fontWeight: 900,
            fontSize: COMPACT_TITLE_SIZE,
            color: "white",
            marginBottom: COMPACT_PANEL_PADDING,
            lineHeight: 1.2,
          }}
        >
          {segment.title}
        </div>
        <ListItems segment={segment} startMs={segment.panelStartMs} revealMode="anchor" slideDirection={side} />
      </PanelOverlay>
    </AbsoluteFill>
  );
};

// --- Top panel (horizontal strip across top half, video below) ---

const TOP_PANEL_PADDING = 80;
const TOP_TITLE_SIZE = 48;
const TOP_SLIDE_PX = 60;

const TopPanel: React.FC<{ segment: ListSegment; motion: PanelMotion }> = ({ segment, motion }) => {
  const { width, height } = useVideoConfig();
  const theme = useTheme();
  const panelHeight = height * 0.5;
  const { panelProgress } = motion;
  const blur = useMotionBlur({ dx: 0, dy: motion.velocity * TOP_SLIDE_PX }, motion.blur);

  return (
    <AbsoluteFill>
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width,
          height: panelHeight,
          background: theme.panelBg,
          backdropFilter: "blur(10px)",
          padding: TOP_PANEL_PADDING,
          opacity: interpolate(panelProgress, [0, 1], [0, 1]),
          transform: `translateY(${interpolate(panelProgress, [0, 1], [-TOP_SLIDE_PX, 0])}px)`,
          boxShadow: "0 4px 40px rgba(0, 0, 0, 0.4)",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          ...blur.style,
        }}
      >
        {blur.defs}
        <div
          style={{
            fontFamily: themeFont(theme.font),
            fontWeight: 900,
            fontSize: TOP_TITLE_SIZE,
            color: "white",
            marginBottom: TOP_PANEL_PADDING,
            lineHeight: 1.2,
            whiteSpace: "normal",
          }}
        >
          {segment.title}
        </div>
        <ListItems
          segment={segment}
          startMs={segment.panelStartMs}
          revealMode="anchor"
          slideDirection="up"
          itemFontSize={48}
          itemFontWeight={600}
          iconSize={40}
          itemGap={36}
          panelProgress={panelProgress}
        />
      </div>
    </AbsoluteFill>
  );
};

// --- Center panel (fullscreen centered) ---

const CENTER_TITLE_SIZE = 120;
const CENTER_ITEM_FONT_SIZE = 52;
const CENTER_ITEM_GAP = 28;
const CENTER_ICON_SIZE = 28;
const CENTER_BAR_HEIGHT = 72;

const CenterPanel: React.FC<{ segment: ListSegment; panelProgress: number }> = ({ segment, panelProgress }) => {
  const theme = useTheme();
  return (
    <AbsoluteFill
      style={{
        background: theme.panelBg,
        backdropFilter: "blur(10px)",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
        padding: 80,
        opacity: interpolate(panelProgress, [0, 1], [0, 1]),
      }}
    >
      <div
        style={{
          fontFamily: themeFont(theme.font),
          fontWeight: 900,
          fontSize: CENTER_TITLE_SIZE,
          color: "white",
          marginBottom: 80,
          lineHeight: 1.2,
          textAlign: "center",
        }}
      >
        {segment.title}
      </div>
      <div style={{ width: "80%", maxWidth: 1200 }}>
        <ListItems
          segment={segment}
          startMs={segment.panelStartMs}
          revealMode="anchor"
          slideDirection="up"
          renderContent="hybrid"
          itemFontSize={CENTER_ITEM_FONT_SIZE}
          itemFontWeight={700}
          iconSize={CENTER_ICON_SIZE}
          itemGap={CENTER_ITEM_GAP}
          barHeight={CENTER_BAR_HEIGHT}
          panelProgress={panelProgress}
        />
      </div>
    </AbsoluteFill>
  );
};

// --- Unified dispatcher: side × size ---

/** Where the panel is in its entrance/exit, how fast that is changing, and whether it motion-blurs. */
interface PanelMotion {
  panelProgress: number;
  /** change in panelProgress this frame; × the panel's slide distance = px moved, for the blur */
  velocity: number;
  blur: boolean;
}

export const ListPanelOverlay: React.FC<{ segment: ListSegment; blur?: boolean }> = ({ segment, blur = true }) => {
  const durationMs = segment.panelEndMs - segment.panelStartMs;
  const panelProgress = usePanelTransition(durationMs);
  const velocity = usePanelVelocity(durationMs);
  const motion: PanelMotion = { panelProgress, velocity, blur };
  const { panelSide: side, panelSize: size } = segment;

  if (side === "center") {
    return <CenterPanel segment={segment} panelProgress={panelProgress} />;
  }
  if (side === "top") {
    return <TopPanel segment={segment} motion={motion} />;
  }
  if (size === "full") {
    return <FullSizePanel segment={segment} motion={motion} side={side} />;
  }
  if (size === "gradient" || size === "gradient-light") {
    return (
      <GradientPanel segment={segment} motion={motion} side={side} tone={size === "gradient" ? "dark" : "light"} />
    );
  }
  return <CompactPanel segment={segment} motion={motion} side={side} />;
};
