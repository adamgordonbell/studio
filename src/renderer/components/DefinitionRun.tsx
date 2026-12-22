import React from "react";
import { AbsoluteFill, Sequence, useVideoConfig, interpolate } from "remotion";
import { fontFamily } from "../font";
import type { Token } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { useTokenReveal, SPRING, useTransition, msToFrame } from "../utils";

interface DefinitionSegment {
  startMs: number;
  endMs: number;
  visibleTokens: Token[];
}
interface DefinitionRunProps {
  heading?: string;
  source?: string;
  segments: DefinitionSegment[];
  runStartMs: number;
  /** the entry's own length in frames (CompositionRenderer) */
  lengthFrames?: number;
}

const DefinitionPhrase: React.FC<{ segment: DefinitionSegment; heading?: string; source?: string }> = ({
  segment,
  heading,
  source,
}) => {
  const { width, height } = useVideoConfig();
  const theme = useTheme();

  const phraseDurationMs = segment.endMs - segment.startMs;
  const { style: transitionStyle } = useTransition(phraseDurationMs, {
    enterSpring: SPRING.tokenReveal,
    enter: "slide-up",
    exit: "fade",
    slideDistance: 30,
  });

  const headingFontSize = Math.round(height * 0.065);
  const bodyFontSize = Math.round(height * 0.038);
  const sourceFontSize = Math.round(height * 0.024);
  const cardPadding = Math.round(width * 0.06);

  const visibleTokens = segment.visibleTokens;

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        ...transitionStyle,
      }}
    >
      <div
        style={{
          width: width * 0.82,
          padding: cardPadding,
          display: "flex",
          flexDirection: "column",
          gap: Math.round(height * 0.025),
          // A card behind the text: over a busy talking-head shot the bare text was unreadable.
          background: theme.panelBg,
          backdropFilter: "blur(12px)",
          borderRadius: Math.round(width * 0.015),
          boxShadow: "0 16px 48px rgba(0, 0, 0, 0.45)",
        }}
      >
        {/* Heading */}
        {heading && (
          <div
            style={{
              fontFamily,
              fontWeight: 900,
              fontSize: headingFontSize,
              color: "white",
              lineHeight: 1.2,
            }}
          >
            {heading}
          </div>
        )}

        {/* Horizontal rule */}
        {heading && (
          <div
            style={{
              width: Math.round(width * 0.12),
              height: 4,
              backgroundColor: theme.accent,
              borderRadius: 2,
            }}
          />
        )}

        {/* Body text — word-by-word reveal */}
        <div
          style={{
            fontFamily,
            fontWeight: 700,
            fontSize: bodyFontSize,
            color: "rgba(255, 255, 255, 0.9)",
            lineHeight: 1.5,
          }}
        >
          {visibleTokens.map((token, idx) => (
            <DefinitionToken key={`token-${idx}`} token={token} segmentStartMs={segment.startMs} idx={idx} />
          ))}
        </div>

        {/* Source attribution */}
        {source && (
          <div
            style={{
              fontFamily,
              fontWeight: 700,
              fontSize: sourceFontSize,
              color: "rgba(255, 255, 255, 0.5)",
              marginTop: Math.round(height * 0.02),
            }}
          >
            Source: {source}
          </div>
        )}
      </div>
    </AbsoluteFill>
  );
};

const DefinitionToken: React.FC<{
  token: { text: string; displayText?: string; startMs: number; endMs: number };
  segmentStartMs: number;
  idx: number;
}> = ({ token, segmentStartMs, idx }) => {
  const displayText = token.displayText ?? token.text;
  const { isRevealed, entrance } = useTokenReveal(token, segmentStartMs);

  return (
    <span
      style={{
        display: "inline",
        opacity: isRevealed ? interpolate(entrance, [0, 1], [0, 1]) : 0,
      }}
    >
      {idx > 0 ? " " : ""}
      {displayText}
    </span>
  );
};

export const DefinitionRun: React.FC<DefinitionRunProps> = ({
  heading,
  source,
  segments,
  runStartMs,
  lengthFrames,
}) => {
  const { fps, durationInFrames } = useVideoConfig();
  // a run carried onto the composition's last frame (entryFrames) carries its last segment with it
  const held = Math.max(0, durationInFrames - (lengthFrames ?? durationInFrames));

  return (
    <AbsoluteFill>
      {segments.map((segment, i) => {
        const startFrame = msToFrame(segment.startMs - runStartMs, fps);
        const endFrame = msToFrame(segment.endMs - runStartMs, fps) + (i === segments.length - 1 ? held : 0);
        return (
          <Sequence key={`def-${i}`} from={startFrame} durationInFrames={endFrame - startFrame}>
            <DefinitionPhrase
              segment={segment}
              heading={i === 0 ? heading : undefined}
              source={i === segments.length - 1 ? source : undefined}
            />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
