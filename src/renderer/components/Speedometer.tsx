import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import { fontFamily } from "../font";
import { useTheme } from "../ThemeContext";
import { useTransition, SPRING } from "../utils";

// Semicircular tachometer with colored arc segments and animated needle
// Arc spans 180 degrees (left to right): green -> yellow -> red
// Labels: Low, Medium, High, Elite

const SEGMENTS = [
  { label: "Low", color: "#4CAF50", startDeg: 0, endDeg: 45 },
  { label: "Medium", color: "#FFC107", startDeg: 45, endDeg: 90 },
  { label: "High", color: "#FF9800", startDeg: 90, endDeg: 135 },
  { label: "Elite", color: "#F44336", startDeg: 135, endDeg: 180 },
];

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const angleRad = ((180 - angleDeg) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(angleRad),
    y: cy - r * Math.sin(angleRad),
  };
}

function describeArc(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const start = polarToCartesian(cx, cy, r, startDeg);
  const end = polarToCartesian(cx, cy, r, endDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${largeArc} 0 ${end.x} ${end.y}`;
}

export const Speedometer: React.FC<{
  value?: number;
  durationMs: number;
}> = ({ value = 75, durationMs }) => {
  const frame = useCurrentFrame();
  const { fps, height } = useVideoConfig();
  const theme = useTheme();

  // Scale gauge to ~50% of frame height
  const size = Math.round(height * 0.55);
  const cx = size / 2;
  const cy = size / 2 + size * 0.06;
  const outerR = size * 0.42;
  const innerR = size * 0.28;
  const midR = (outerR + innerR) / 2;
  const arcWidth = outerR - innerR;

  const { style: transitionStyle } = useTransition(durationMs, {
    enterSpring: SPRING.gauge,
    enter: "scale",
    exit: "fade",
    scaleFrom: 0.5,
  });

  const needleProgress = spring({
    frame: Math.max(0, frame - 10),
    fps,
    config: SPRING.needle,
    durationInFrames: 60,
  });

  const targetAngle = (value / 100) * 180;
  const needleAngle = interpolate(needleProgress, [0, 1], [0, targetAngle]);

  const needleLen = outerR + 8;
  const needleTip = polarToCartesian(cx, cy, needleLen, needleAngle);

  const labelFontSize = Math.round(size * 0.05);

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        justifyContent: "center",
        alignItems: "flex-start",
        paddingTop: height * 0.05,
        ...transitionStyle,
      }}
    >
      {/* Dark backdrop for readability */}
      <div
        style={{
          position: "relative",
          width: size,
          height: size * 0.62,
          background: "rgba(15, 12, 40, 0.7)",
          borderRadius: 20,
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          backdropFilter: "blur(8px)",
        }}
      >
        <svg width={size} height={size * 0.6} viewBox={`0 0 ${size} ${size * 0.6}`} style={{ overflow: "visible" }}>
          {/* Arc segments */}
          {SEGMENTS.map((seg) => (
            <path
              key={seg.label}
              d={describeArc(cx, cy, midR, seg.startDeg, seg.endDeg)}
              fill="none"
              stroke={seg.color}
              strokeWidth={arcWidth}
              strokeLinecap="butt"
              opacity={0.85}
            />
          ))}

          {/* Segment divider lines */}
          {[45, 90, 135].map((deg) => {
            const outer = polarToCartesian(cx, cy, outerR + 2, deg);
            const inner = polarToCartesian(cx, cy, innerR - 2, deg);
            return (
              <line
                key={`div-${deg}`}
                x1={inner.x}
                y1={inner.y}
                x2={outer.x}
                y2={outer.y}
                stroke="rgba(0,0,0,0.3)"
                strokeWidth={2}
              />
            );
          })}

          {/* Labels */}
          {SEGMENTS.map((seg) => {
            const midAngle = (seg.startDeg + seg.endDeg) / 2;
            const labelR = outerR + size * 0.06;
            const pos = polarToCartesian(cx, cy, labelR, midAngle);
            return (
              <text
                key={`label-${seg.label}`}
                x={pos.x}
                y={pos.y}
                textAnchor="middle"
                dominantBaseline="middle"
                fill="white"
                fontFamily={fontFamily}
                fontWeight={700}
                fontSize={labelFontSize}
                opacity={0.9}
              >
                {seg.label}
              </text>
            );
          })}

          {/* Needle */}
          <line
            x1={cx}
            y1={cy}
            x2={needleTip.x}
            y2={needleTip.y}
            stroke={theme.accent}
            strokeWidth={4}
            strokeLinecap="round"
          />

          {/* Center hub */}
          <circle cx={cx} cy={cy} r={10} fill={theme.accent} />
          <circle cx={cx} cy={cy} r={5} fill="rgba(0,0,0,0.3)" />
        </svg>
      </div>
    </AbsoluteFill>
  );
};
