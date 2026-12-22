import React from "react";
import { AbsoluteFill, Sequence, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import { fontFamily } from "../font";
import { useTheme } from "../ThemeContext";
import { SPRING, useTransition, msToFrame } from "../utils";

// Layout (1920x1080 canvas)
const CHART_WIDTH = 740;
const CHART_HEIGHT = 440;
const GAUGE_SIZE = 180;

// Chart colors (from reference)
const BANDS = [
  { label: "Elite", color: "#E8A838" },
  { label: "High", color: "#C76B8F" },
  { label: "Medium", color: "#8B6BAD" },
  { label: "Low", color: "#5B6BC0" },
];

// The deployment frequency line path — starts in Low, climbs through bands to Elite
// Coordinates relative to the chart area (0,0 = top-left of bands area)
// Y: 0 = top of Elite, 1 = bottom of Low
const LINE_PATH =
  "M 0,0.88 C 15,0.85 25,0.82 40,0.78 C 55,0.74 60,0.55 70,0.45 " +
  "C 80,0.35 85,0.18 95,0.12 C 105,0.06 110,0.08 120,0.15 " +
  "C 130,0.22 140,0.35 155,0.28 C 170,0.21 180,0.25 195,0.22 " +
  "C 210,0.19 225,0.28 240,0.24 C 255,0.20 270,0.22 285,0.20 " +
  "C 300,0.18 320,0.15 340,0.12 C 360,0.09 380,0.10 400,0.08";

// Pre-scale the path to pixel coordinates (deterministic from constants)
const SCALED_LINE_PATH = LINE_PATH.replace(/(\d+\.?\d*),(\d+\.?\d*)/g, (_, xStr: string, yStr: string) => {
  const x = (parseFloat(xStr) / 400) * CHART_WIDTH;
  const y = parseFloat(yStr) * CHART_HEIGHT;
  return `${x.toFixed(1)},${y.toFixed(1)}`;
});

const DeployFreqChart: React.FC<{ frame: number }> = ({ frame }) => {
  const bandHeight = CHART_HEIGHT / 4;

  // Line draw animation: starts at frame 15 (~0.5s), takes ~3.5s
  const lineProgress = interpolate(frame, [15, 120], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Approximate total path length for stroke-dashoffset animation
  const totalLength = 1100;

  const PANEL_PAD = 20;
  const TITLE_HEIGHT = 50;
  const panelWidth = CHART_WIDTH + PANEL_PAD * 2 + 40; // extra for Y-axis label
  const panelHeight = CHART_HEIGHT + TITLE_HEIGHT + PANEL_PAD * 2 + 40; // extra for Time label

  return (
    <div
      style={{
        position: "relative",
        width: panelWidth,
        fontFamily,
      }}
    >
      {/* Panel background — wraps title + chart + labels */}
      <div
        style={{
          position: "relative",
          width: panelWidth,
          height: panelHeight,
          background: "rgba(30, 25, 60, 0.85)",
          borderRadius: 20,
          backdropFilter: "blur(12px)",
          padding: PANEL_PAD,
          boxSizing: "border-box",
        }}
      >
        {/* Title */}
        <div
          style={{
            fontWeight: 700,
            fontSize: 34,
            color: "white",
            textAlign: "center",
            marginBottom: 10,
            height: TITLE_HEIGHT,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          Deployment Frequency
        </div>

        {/* Chart area with Y-axis label */}
        <div style={{ position: "relative", marginLeft: 40 }}>
          {/* Y-axis label */}
          <div
            style={{
              position: "absolute",
              left: -35,
              top: "50%",
              transform: "rotate(-90deg) translateX(-50%)",
              transformOrigin: "0 0",
              fontWeight: 600,
              fontSize: 16,
              color: "rgba(255,255,255,0.7)",
              whiteSpace: "nowrap",
              letterSpacing: 0.5,
            }}
          >
            Deploys Per Day
          </div>

          {/* Bands container */}
          <div
            style={{
              position: "relative",
              width: CHART_WIDTH,
              height: CHART_HEIGHT,
              overflow: "hidden",
              borderRadius: 4,
            }}
          >
            {/* Color bands */}
            {BANDS.map((band, i) => (
              <div
                key={band.label}
                style={{
                  position: "absolute",
                  left: 0,
                  top: i * bandHeight,
                  width: CHART_WIDTH,
                  height: bandHeight,
                  background: band.color,
                  borderBottom: i < 3 ? "1px solid rgba(255,255,255,0.15)" : "none",
                }}
              />
            ))}

            {/* Band labels */}
            {BANDS.map((band, i) => (
              <div
                key={`label-${band.label}`}
                style={{
                  position: "absolute",
                  left: 12,
                  top: i * bandHeight + bandHeight / 2,
                  transform: "translateY(-50%)",
                  fontWeight: 700,
                  fontSize: 28,
                  color: "white",
                  textShadow: "0 1px 4px rgba(0,0,0,0.3)",
                }}
              >
                {band.label}
              </div>
            ))}

            {/* Animated line */}
            <svg width={CHART_WIDTH} height={CHART_HEIGHT} style={{ position: "absolute", top: 0, left: 0 }}>
              {/* Starting dot */}
              <circle cx={6} cy={CHART_HEIGHT * 0.88} r={4} fill="white" opacity={lineProgress > 0 ? 1 : 0} />
              <path
                d={SCALED_LINE_PATH}
                fill="none"
                stroke="white"
                strokeWidth={3}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={totalLength}
                strokeDashoffset={totalLength * (1 - lineProgress)}
              />
            </svg>
          </div>
        </div>

        {/* X-axis label */}
        <div
          style={{
            fontWeight: 600,
            fontSize: 20,
            color: "rgba(255,255,255,0.7)",
            textAlign: "center",
            marginTop: 10,
          }}
        >
          Time
        </div>
      </div>
    </div>
  );
};

const SpeedometerGauge: React.FC<{ frame: number; fps: number }> = ({ frame, fps }) => {
  const theme = useTheme();

  // Gauge entrance: scales up from 0 starting at frame 60 (~2s)
  const gaugeEntrance = spring({
    frame: Math.max(0, frame - 60),
    fps,
    config: SPRING.gauge,
    durationInFrames: 20,
  });

  // Needle rotation: starts after gauge appears, springs to target
  const needleProgress = spring({
    frame: Math.max(0, frame - 70),
    fps,
    config: SPRING.needle,
    durationInFrames: 90,
  });
  const needleAngle = interpolate(needleProgress, [0, 1], [-130, 150]);

  const cx = GAUGE_SIZE / 2;
  const cy = GAUGE_SIZE / 2;
  const needleLen = GAUGE_SIZE * 0.38;

  return (
    <div
      style={{
        width: GAUGE_SIZE,
        height: GAUGE_SIZE,
        transform: `scale(${interpolate(gaugeEntrance, [0, 1], [0.3, 1])})`,
        opacity: interpolate(gaugeEntrance, [0, 1], [0, 1]),
      }}
    >
      <svg width={GAUGE_SIZE} height={GAUGE_SIZE} viewBox={`0 0 ${GAUGE_SIZE} ${GAUGE_SIZE}`}>
        {/* Outer white ring */}
        <circle cx={cx} cy={cy} r={GAUGE_SIZE * 0.46} fill="none" stroke="rgba(255,255,255,0.85)" strokeWidth={5} />
        {/* Light blue ring band */}
        <circle
          cx={cx}
          cy={cy}
          r={GAUGE_SIZE * 0.4}
          fill="none"
          stroke={theme.secondary}
          strokeWidth={GAUGE_SIZE * 0.08}
          opacity={0.7}
        />
        {/* Mid blue ring band */}
        <circle
          cx={cx}
          cy={cy}
          r={GAUGE_SIZE * 0.3}
          fill="none"
          stroke={theme.accent}
          strokeWidth={GAUGE_SIZE * 0.1}
          opacity={0.8}
        />
        {/* Inner blue-purple fill */}
        <circle cx={cx} cy={cy} r={GAUGE_SIZE * 0.22} fill={theme.accent} />
        {/* Core dark */}
        <circle cx={cx} cy={cy} r={GAUGE_SIZE * 0.14} fill={theme.primary} />
        {/* Center point */}
        <circle cx={cx} cy={cy} r={GAUGE_SIZE * 0.04} fill="rgba(255,255,255,0.3)" />

        {/* Needle */}
        <line
          x1={cx}
          y1={cy}
          x2={cx + needleLen * Math.cos((needleAngle * Math.PI) / 180)}
          y2={cy + needleLen * Math.sin((needleAngle * Math.PI) / 180)}
          stroke="white"
          strokeWidth={2}
          strokeLinecap="round"
        />

        {/* Center dot */}
        <circle cx={cx} cy={cy} r={3} fill="white" />
      </svg>
    </div>
  );
};

interface GaugeSegment {
  startMs: number;
  endMs: number;
}
interface GaugeRunProps {
  segments: GaugeSegment[];
  runStartMs: number;
  /** the entry's own length in frames (CompositionRenderer) */
  lengthFrames?: number;
}

const GaugePhrase: React.FC<{ segment: GaugeSegment }> = ({ segment }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const phraseDurationMs = segment.endMs - segment.startMs;

  const { style } = useTransition(phraseDurationMs, {
    enterSpring: SPRING.panel,
    enter: "slide-left",
    exit: "fade",
    slideDistance: 120,
  });

  return (
    <AbsoluteFill>
      {/* Chart + Gauge on left */}
      <div
        style={{
          position: "absolute",
          left: 20,
          top: 0,
          width: `calc(58% - 20px)`,
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          ...style,
        }}
      >
        {/* Speedometer above chart */}
        <div style={{ marginBottom: 16 }}>
          <SpeedometerGauge frame={frame} fps={fps} />
        </div>

        {/* Deployment frequency chart */}
        <DeployFreqChart frame={frame} />
      </div>
    </AbsoluteFill>
  );
};

export const GaugeRun: React.FC<GaugeRunProps> = ({ segments, runStartMs, lengthFrames }) => {
  const { fps, durationInFrames } = useVideoConfig();
  // a run carried onto the composition's last frame (entryFrames) carries its last segment with it
  const held = Math.max(0, durationInFrames - (lengthFrames ?? durationInFrames));

  return (
    <AbsoluteFill>
      {segments.map((segment, i) => {
        const startFrame = msToFrame(segment.startMs - runStartMs, fps);
        const endFrame = msToFrame(segment.endMs - runStartMs, fps) + (i === segments.length - 1 ? held : 0);
        return (
          <Sequence key={`gauge-${i}`} from={startFrame} durationInFrames={endFrame - startFrame}>
            <GaugePhrase segment={segment} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
