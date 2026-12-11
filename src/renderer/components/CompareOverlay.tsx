import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { fontFamily } from "../font";
import { useTheme } from "../ThemeContext";
import { SPRING, useTransition } from "../utils";

const CARD_GAP = 40;
const CARD_BORDER_RADIUS = 16;

// --- Classic compare card (no title/results) ---

const CompareCard: React.FC<{
  label: string;
  side: "left" | "right";
  cardWidth: number;
  cardHeight: number;
  frameHeight: number;
  entrance: number;
  accentColor: string;
}> = ({ label, side, cardWidth, cardHeight, frameHeight, entrance, accentColor }) => {
  const fitted = fitText({
    fontFamily,
    text: label,
    withinWidth: cardWidth * 0.75,
    textTransform: "none",
  });

  const maxFont = frameHeight * 0.07;
  const fontSize = Math.min(fitted.fontSize, maxFont);

  const slideX = side === "left" ? -60 : 60;

  return (
    <div
      style={{
        width: cardWidth,
        height: cardHeight,
        borderRadius: CARD_BORDER_RADIUS,
        background: "rgba(255, 255, 255, 0.12)",
        backdropFilter: "blur(8px)",
        border: `2px solid ${accentColor}40`,
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
        padding: "40px 30px",
        opacity: interpolate(entrance, [0, 1], [0, 1]),
        transform: `translateX(${interpolate(entrance, [0, 1], [slideX, 0])}px)`,
      }}
    >
      <div
        style={{
          fontFamily,
          fontWeight: 900,
          fontSize,
          color: "white",
          textAlign: "center",
          lineHeight: 1.3,
        }}
      >
        {label}
      </div>
    </div>
  );
};

// --- Scorecard result icon (big check/X with stamp animation) ---

const ResultIcon: React.FC<{
  result: "win" | "lose";
  entrance: number;
  size: number;
}> = ({ result, entrance, size }) => {
  const isWin = result === "win";
  const color = isWin ? "#22c55e" : "#ef4444";
  const glowColor = isWin ? "rgba(34, 197, 94, 0.6)" : "rgba(239, 68, 68, 0.5)";

  // Hard stamp: overshoot then settle
  const scale = interpolate(entrance, [0, 0.4, 0.65, 0.85, 1], [0.1, 1.6, 0.9, 1.08, 1]);
  const opacity = interpolate(entrance, [0, 0.2], [0, 1]);
  // X lands at an angle, check lands straight
  const rotation = isWin ? 0 : interpolate(entrance, [0, 0.4, 0.7, 1], [-20, 8, -3, 0]);
  // Winner pulses gently after landing
  const pulse = isWin ? 1 + Math.sin(entrance * Math.PI * 3) * 0.03 * Math.min(1, entrance) : 1;

  return (
    <div
      style={{
        width: size,
        height: size,
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        opacity,
        transform: `scale(${scale * pulse}) rotate(${rotation}deg)`,
        filter: `drop-shadow(0 0 ${size * 0.15}px ${glowColor})`,
      }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {isWin ? (
          <path d="M4 13l5 5L20 6" stroke={color} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        ) : (
          <>
            <path d="M5 5l14 14" stroke={color} strokeWidth="4" strokeLinecap="round" />
            <path d="M19 5L5 19" stroke={color} strokeWidth="4" strokeLinecap="round" />
          </>
        )}
      </svg>
    </div>
  );
};

// --- Scorecard mode (with title + results) ---

const ScorecardOverlay: React.FC<{
  left: string;
  right: string;
  title: string;
  leftResult: "win" | "lose";
  rightResult: "win" | "lose";
  durationMs: number;
}> = ({ left, right, title, leftResult, rightResult, durationMs }) => {
  const frame = useCurrentFrame();
  const { fps, height } = useVideoConfig();
  const theme = useTheme();

  const { style: containerStyle } = useTransition(durationMs, {
    enter: "fade",
    exit: "fade",
  });

  // Staggered entrances
  const titleEntrance = spring({
    frame: Math.max(0, frame - 3),
    fps,
    config: { damping: 16, stiffness: 180, mass: 0.6 },
    durationInFrames: 12,
  });

  const nameEntrance = spring({
    frame: Math.max(0, frame - 8),
    fps,
    config: SPRING.card,
    durationInFrames: 12,
  });

  const leftIconEntrance = spring({
    frame: Math.max(0, frame - 14),
    fps,
    config: { damping: 10, stiffness: 200, mass: 0.4 },
    durationInFrames: 15,
  });

  const rightIconEntrance = spring({
    frame: Math.max(0, frame - 17),
    fps,
    config: { damping: 10, stiffness: 200, mass: 0.4 },
    durationInFrames: 15,
  });

  const nameFontSize = Math.min(height * 0.1, 110);
  const titleFontSize = Math.min(height * 0.065, 75);
  const iconSize = Math.min(height * 0.4, 320);
  const dividerHeight = height * 0.5;

  return (
    <AbsoluteFill
      style={{
        background: "rgba(10, 10, 30, 0.75)",
        backdropFilter: "blur(6px)",
        ...containerStyle,
      }}
    >
      {/* Title at top */}
      <div
        style={{
          position: "absolute",
          top: "12%",
          left: 0,
          right: 0,
          textAlign: "center",
          fontFamily,
          fontWeight: 900,
          fontSize: titleFontSize,
          color: "white",
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          opacity: interpolate(titleEntrance, [0, 1], [0, 1]),
          transform: `translateY(${interpolate(titleEntrance, [0, 1], [-20, 0])}px)`,
        }}
      >
        {title}
      </div>

      {/* Center divider */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          transform: "translate(-50%, -50%)",
          width: 3,
          height: dividerHeight,
          background: `linear-gradient(transparent, ${theme.accent}60, transparent)`,
          opacity: interpolate(nameEntrance, [0, 1], [0, 0.6]),
        }}
      />

      {/* Left side */}
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: "50%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          gap: 20,
        }}
      >
        <div
          style={{
            opacity: interpolate(nameEntrance, [0, 1], [0, 1]),
            transform: `translateX(${interpolate(nameEntrance, [0, 1], [-40, 0])}px)`,
          }}
        >
          <ResultIcon result={leftResult} entrance={leftIconEntrance} size={iconSize} />
        </div>
        <div
          style={{
            fontFamily,
            fontWeight: 900,
            fontSize: nameFontSize,
            color: leftResult === "win" ? "#ffffff" : "rgba(255,255,255,0.3)",
            opacity: interpolate(nameEntrance, [0, 1], [0, 1]),
            transform: `translateX(${interpolate(nameEntrance, [0, 1], [-40, 0])}px)`,
          }}
        >
          {left}
        </div>
      </div>

      {/* Right side */}
      <div
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          width: "50%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          gap: 20,
        }}
      >
        <div
          style={{
            opacity: interpolate(nameEntrance, [0, 1], [0, 1]),
            transform: `translateX(${interpolate(nameEntrance, [0, 1], [40, 0])}px)`,
          }}
        >
          <ResultIcon result={rightResult} entrance={rightIconEntrance} size={iconSize} />
        </div>
        <div
          style={{
            fontFamily,
            fontWeight: 900,
            fontSize: nameFontSize,
            color: rightResult === "win" ? "#ffffff" : "rgba(255,255,255,0.3)",
            opacity: interpolate(nameEntrance, [0, 1], [0, 1]),
            transform: `translateX(${interpolate(nameEntrance, [0, 1], [40, 0])}px)`,
          }}
        >
          {right}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// --- Main export: auto-selects mode based on props ---

export const CompareOverlay: React.FC<{
  left: string;
  right: string;
  title?: string;
  "left-result"?: string;
  "right-result"?: string;
  bg?: string;
  durationMs: number;
}> = (props) => {
  const { left, right, title, bg: bgProp, durationMs } = props;
  const leftResult = props["left-result"] as "win" | "lose" | undefined;
  const rightResult = props["right-result"] as "win" | "lose" | undefined;

  // Scorecard mode: has title + results
  if (title && leftResult && rightResult) {
    return (
      <ScorecardOverlay
        left={left}
        right={right}
        title={title}
        leftResult={leftResult}
        rightResult={rightResult}
        durationMs={durationMs}
      />
    );
  }

  // Classic mode: simple side-by-side cards
  return <ClassicCompare left={left} right={right} bg={bgProp} durationMs={durationMs} />;
};

const ClassicCompare: React.FC<{
  left: string;
  right: string;
  bg?: string;
  durationMs: number;
}> = ({ left, right, bg: bgProp, durationMs }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const theme = useTheme();

  const bg = bgProp ?? "#1a1a2e";

  const cardWidth = (width - CARD_GAP * 3) / 2;
  const cardHeight = height * 0.45;

  const { style: containerStyle } = useTransition(durationMs, {
    enter: "fade",
    exit: "fade",
  });

  const leftEntrance = spring({
    frame: Math.max(0, frame - 5),
    fps,
    config: SPRING.card,
    durationInFrames: 12,
  });

  const rightEntrance = spring({
    frame: Math.max(0, frame - 10),
    fps,
    config: SPRING.card,
    durationInFrames: 12,
  });

  const vsEntrance = spring({
    frame: Math.max(0, frame - 15),
    fps,
    config: { damping: 14, stiffness: 150, mass: 0.5 },
    durationInFrames: 10,
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: bg,
        ...containerStyle,
      }}
    >
      <AbsoluteFill
        style={{
          display: "flex",
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          gap: CARD_GAP,
          padding: `0 ${CARD_GAP}px`,
        }}
      >
        <CompareCard
          label={left}
          side="left"
          cardWidth={cardWidth}
          cardHeight={cardHeight}
          frameHeight={height}
          entrance={leftEntrance}
          accentColor={theme.accent}
        />

        {/* VS badge */}
        <div
          style={{
            position: "absolute",
            zIndex: 1,
            opacity: interpolate(vsEntrance, [0, 1], [0, 1]),
            transform: `scale(${interpolate(vsEntrance, [0, 1], [0.3, 1])})`,
          }}
        >
          <div
            style={{
              width: 64,
              height: 64,
              borderRadius: "50%",
              background: theme.accent,
              display: "flex",
              justifyContent: "center",
              alignItems: "center",
              fontFamily,
              fontWeight: 900,
              fontSize: 22,
              color: "white",
              boxShadow: "0 4px 20px rgba(0,0,0,0.4)",
            }}
          >
            VS
          </div>
        </div>

        <CompareCard
          label={right}
          side="right"
          cardWidth={cardWidth}
          cardHeight={cardHeight}
          frameHeight={height}
          entrance={rightEntrance}
          accentColor={theme.secondary}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
