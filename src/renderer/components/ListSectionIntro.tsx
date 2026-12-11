import React from "react";
import { SrcVideo } from "../SrcVideo";
import { AbsoluteFill, staticFile, useCurrentFrame, useVideoConfig, spring, interpolate } from "remotion";
import { fitText } from "@remotion/layout-utils";
import { fontFamily } from "../font";
import { useTheme } from "../ThemeContext";
import { DecorativeRings } from "./DecorativeRings";

interface ListSectionIntroProps {
  title: string;
  items: { text: string; reveal: boolean }[];
  variant: number;
  durationMs: number;
}

// Bar colors for variant 1 (falling bars)
const BAR_COLORS = ["#facc15", "#ef4444", "#ffffff", "#8b5cf6", "#3b82f6", "#ec4899"];

// Deterministic bar configs for variant 1
const SEED_BARS = Array.from({ length: 24 }, (_, i) => ({
  x: (i * 137.5) % 100,
  width: 8 + (i % 3) * 4,
  height: 60 + ((i * 31) % 120),
  color: BAR_COLORS[i % BAR_COLORS.length],
  speed: 0.6 + ((i * 17) % 40) / 40,
  delay: (i % 8) * 2,
}));

export const ListSectionIntro: React.FC<ListSectionIntroProps> = ({ title, items, variant, durationMs }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const theme = useTheme();

  // Find reveal item index, fallback to last
  const revealIdx = items.findIndex((i) => i.reveal);
  const activeIdx = revealIdx >= 0 ? revealIdx : items.length - 1;

  // Scale all timing proportionally to durationMs (reference: 5000ms = 150 frames @ 30fps)
  const totalFrames = Math.round((durationMs / 1000) * fps);
  const scale = totalFrames / 150;

  // Timing (frame-based, scaled)
  const stagger = Math.round(5 * scale);
  const unblurStart = Math.round(40 * scale);
  const unblurDur = Math.round(15 * scale);
  const barsStart = Math.round(60 * scale); // variant 1 only
  const transitionStart = Math.round(70 * scale);
  const pillStart = Math.round(95 * scale); // variant 1 only
  const checkStart = Math.round(105 * scale); // variant 1 only

  const listFontSize = variant === 0 ? 48 : 44;

  // Per-item animation state
  const animItems = items.map((item, i) => {
    const entranceFrame = Math.max(0, frame - i * stagger);
    const entrance = spring({
      frame: entranceFrame,
      fps,
      config: { damping: 10, stiffness: 180, mass: 0.5 },
      durationInFrames: 12,
    });

    const isActive = i === activeIdx;

    // All items start blurred; active item un-blurs
    const blur = isActive
      ? interpolate(frame, [unblurStart, unblurStart + unblurDur], [8, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 8;

    const transitionProgress =
      frame >= transitionStart
        ? spring({
            frame: frame - transitionStart,
            fps,
            config: { damping: 14, stiffness: 80, mass: 0.8 },
            durationInFrames: 20,
          })
        : 0;

    const itemOpacity = isActive
      ? 1
      : interpolate(transitionProgress, [0, variant === 0 ? 0.6 : 0.5], [1, 0], {
          extrapolateRight: "clamp",
        });
    const itemSlide = isActive ? 0 : transitionProgress * (variant === 0 ? 60 : 40);

    return { ...item, entrance, blur, isActive, itemOpacity, itemSlide, transitionProgress };
  });

  // List title fade
  const listTitleFade = interpolate(frame, [transitionStart, transitionStart + 10], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Active item transition progress
  const t = animItems[activeIdx]?.transitionProgress ?? 0;

  // Active item text for title sizing
  const activeText =
    variant === 1 ? `${items.length - activeIdx}.  ${items[activeIdx]?.text ?? ""}` : (items[activeIdx]?.text ?? "");
  const titleFitted = fitText({ fontFamily, text: activeText, withinWidth: width * (variant === 0 ? 0.78 : 0.7) });
  const titleFontSize = Math.min(titleFitted.fontSize, height * (variant === 0 ? 0.12 : 0.11));
  const growScale = interpolate(t, [0, 1], [1, titleFontSize / listFontSize]);

  // List title sizing
  const ltFit = fitText({ fontFamily, text: title, withinWidth: width * (variant === 0 ? 0.65 : 0.6) });
  const ltSize = Math.min(ltFit.fontSize, variant === 0 ? 110 : 90);

  // Lift amount: items above active + gap + title marginBottom
  const gap = variant === 0 ? 24 : 20;
  const marginBottom = variant === 0 ? 50 : 40;
  const liftAmount = -activeIdx * (listFontSize * 1.2 + gap) - marginBottom;
  const centerShiftAmount = width * (variant === 0 ? 0.18 : 0.12);

  // Variant 0: bullet fade + decorative circles
  const bulletFade = variant === 0 ? interpolate(t, [0, 0.4], [1, 0], { extrapolateRight: "clamp" }) : 1;

  // Variant 0: circle animation
  const circlesFade =
    variant === 0
      ? interpolate(frame, [transitionStart - 5, transitionStart + 20], [0.06, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  // Variant 1: bars, pill, checkmark
  const barsActive = variant === 1 && frame >= barsStart;
  const barsElapsed = Math.max(0, frame - barsStart);
  const barsFade =
    variant === 1
      ? interpolate(frame, [barsStart + 40, barsStart + 55], [1, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 0;

  const pillProgress =
    variant === 1 && frame >= pillStart
      ? spring({
          frame: frame - pillStart,
          fps,
          config: { damping: 12, stiffness: 100, mass: 0.6 },
          durationInFrames: 15,
        })
      : 0;

  const checkProgress =
    variant === 1 && frame >= checkStart
      ? spring({
          frame: frame - checkStart,
          fps,
          config: { damping: 8, stiffness: 200, mass: 0.4 },
          durationInFrames: 12,
        })
      : 0;

  const numberPrefix = (i: number) => `${items.length - i}.`;

  return (
    <AbsoluteFill style={{ backgroundColor: theme.panelBg }}>
      {/* Variant 0: decorative circles */}
      {variant === 0 && (
        <>
          <DecorativeRings width={width} height={height} color={theme.accent} variant="bold" />
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              opacity: circlesFade,
            }}
          >
            <DecorativeRings width={width} height={height} color={theme.accent} variant="bold" />
          </div>
        </>
      )}

      {/* Plexus texture overlay */}
      <AbsoluteFill style={{ mixBlendMode: "screen", opacity: 0.06 }}>
        <SrcVideo
          src={staticFile("shared/shots/plexus-network.mp4")}
          playbackRate={0.3}
          objectFit="cover"
          style={{ width: "100%", height: "100%" }}
          muted
        />
      </AbsoluteFill>

      {/* Variant 1: falling bars */}
      {barsActive && (
        <AbsoluteFill style={{ opacity: barsFade, overflow: "hidden" }}>
          {SEED_BARS.map((bar, i) => {
            const barFrame = Math.max(0, barsElapsed - bar.delay);
            const fallDistance = barFrame * 18 * bar.speed;
            const startY = -bar.height - 40;
            const y = startY + fallDistance;
            if (y > height + 50) return null;
            return (
              <div
                key={i}
                style={{
                  position: "absolute",
                  left: `${bar.x}%`,
                  top: y,
                  width: bar.width,
                  height: bar.height,
                  backgroundColor: bar.color,
                  borderRadius: 3,
                }}
              />
            );
          })}
        </AbsoluteFill>
      )}

      {/* Content */}
      <AbsoluteFill
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          padding: 80,
        }}
      >
        {/* List title */}
        <div
          style={{
            fontFamily,
            fontWeight: 900,
            fontSize: ltSize,
            color: "white",
            marginBottom,
            lineHeight: 1.2,
            textAlign: "center",
            opacity: listTitleFade,
          }}
        >
          {title}
        </div>

        {/* Items */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap,
            width: variant === 0 ? "80%" : "75%",
            maxWidth: variant === 0 ? 1200 : 1100,
            alignSelf: "center",
            position: "relative",
          }}
        >
          {animItems.map((item, i) => {
            const slideY = interpolate(item.entrance, [0, 1], [30, 0]);
            const liftY = item.isActive ? interpolate(t, [0, 1], [0, liftAmount]) : 0;
            const centerShift = item.isActive ? interpolate(t, [0, 1], [0, centerShiftAmount]) : 0;

            return (
              <div
                key={i}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: variant === 0 ? 14 : 12,
                  opacity: item.entrance * item.itemOpacity,
                  transform: `translate(${centerShift}px, ${slideY + item.itemSlide + liftY}px)`,
                  filter: item.blur > 0.3 ? `blur(${item.blur}px)` : undefined,
                }}
              >
                {/* Variant 0: bullet dots */}
                {variant === 0 && (!item.isActive || bulletFade > 0.01) && (
                  <div
                    style={{
                      flexShrink: 0,
                      width: 24,
                      height: 24,
                      borderRadius: "50%",
                      background: theme.accent,
                      opacity: item.isActive ? bulletFade : 1,
                    }}
                  />
                )}

                {/* Variant 1: reverse number */}
                {variant === 1 && (
                  <div
                    style={{
                      fontFamily,
                      fontWeight: item.isActive ? 900 : 700,
                      fontSize: listFontSize,
                      color: item.isActive
                        ? interpolate(t, [0, 1], [0.5, 1]) > 0.7
                          ? "white"
                          : "rgba(255,255,255,0.5)"
                        : "rgba(255,255,255,0.5)",
                      minWidth: 60,
                      transform: item.isActive ? `scale(${growScale})` : undefined,
                      transformOrigin: item.isActive ? `${interpolate(t, [0, 1], [0, 50])}% center` : "left center",
                    }}
                  >
                    {numberPrefix(i)}
                  </div>
                )}

                {/* Text */}
                <div
                  style={{
                    position: "relative",
                    fontFamily,
                    fontWeight: item.isActive ? 900 : 700,
                    fontSize: listFontSize,
                    color: "white",
                    lineHeight: 1.2,
                    whiteSpace: "nowrap",
                    transform: item.isActive ? `scale(${growScale})` : undefined,
                    transformOrigin: item.isActive ? `${interpolate(t, [0, 1], [0, 50])}% center` : "left center",
                  }}
                >
                  {item.text}

                  {/* Variant 1: frosted pill behind title */}
                  {variant === 1 && item.isActive && pillProgress > 0.01 && (
                    <div
                      style={{
                        position: "absolute",
                        top: "50%",
                        left: "50%",
                        transform: `translate(-50%, -50%) scaleX(${interpolate(pillProgress, [0, 1], [0.8, 1])})`,
                        backgroundColor: "rgba(255, 255, 255, 0.08)",
                        backdropFilter: "blur(20px)",
                        borderRadius: 16,
                        width: "120%",
                        height: "220%",
                        opacity: pillProgress,
                        zIndex: -1,
                      }}
                    />
                  )}

                  {/* Variant 1: checkmark */}
                  {variant === 1 && item.isActive && checkProgress > 0.01 && (
                    <div
                      style={{
                        position: "absolute",
                        top: "-90%",
                        left: "50%",
                        transform: `translateX(-50%) scale(${checkProgress})`,
                        width: 56,
                        height: 56,
                        borderRadius: "50%",
                        backgroundColor: "rgba(255, 255, 255, 0.15)",
                        display: "flex",
                        justifyContent: "center",
                        alignItems: "center",
                        opacity: checkProgress,
                      }}
                    >
                      <svg width={32} height={32} viewBox="0 0 24 24" fill="none">
                        <path
                          d="M5 13l4 4L19 7"
                          stroke="#22c55e"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
