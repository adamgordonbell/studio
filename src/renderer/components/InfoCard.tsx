import React from "react";
import { Img, staticFile, useVideoConfig } from "remotion";
import type { ImgAnimation, InfoCardPos } from "../../types/timeline";
import { useTheme } from "../ThemeContext";
import { SPRING, useTransition } from "../utils";
import type { TransitionAnimation } from "../utils";
import { PILL_ICONS, TitleIcon } from "./TitlePill";
import type { PillIcon } from "./TitlePill";

/**
 * A themed side card beside the host: a big icon over a bold title and a muted sub line, or a photo
 * with the icon + title as a caption over a gradient. The look comes from one video's hand-made
 * HTML cards (380×262 in a 640-wide frame placed at `img pos=left`,
 * which came out 480×330 at 1920), with the colours taken from the theme instead of hard-coded.
 *
 * Sizes are for a 1920-wide frame and scale with the composition width.
 */

const CARD = {
  width: 480,
  height: 330,
  radius: 30,
  border: 2.5,
  icon: 113,
  title: 40,
  sub: 24,
  gap: 12,
  caption: 33,
} as const;

const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg)$/i;

function isPillIcon(s: string): s is PillIcon {
  return (PILL_ICONS as readonly string[]).includes(s);
}

/** `*x*` → the theme's secondary colour, `_x_` → its accent; the rest as written. */
export function subSpans(sub: string): { text: string; tone?: "secondary" | "accent" }[] {
  const out: { text: string; tone?: "secondary" | "accent" }[] = [];
  for (const part of sub.split(/(\*[^*]+\*|_[^_]+_)/)) {
    if (part === "") continue;
    if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) {
      out.push({ text: part.slice(1, -1), tone: "secondary" });
    } else if (part.length > 2 && part.startsWith("_") && part.endsWith("_")) {
      out.push({ text: part.slice(1, -1), tone: "accent" });
    } else {
      out.push({ text: part });
    }
  }
  return out;
}

const Icon: React.FC<{ icon: string; size: number }> = ({ icon, size }) => {
  if (isPillIcon(icon)) return <TitleIcon icon={icon} fontSize={size} marginRight={0} />;
  if (icon.includes("/") || IMAGE_RE.test(icon)) {
    return <Img src={staticFile(icon)} style={{ width: size, height: size, objectFit: "contain" }} />;
  }
  return <div style={{ fontSize: size, lineHeight: 1 }}>{icon}</div>;
};

export const InfoCard: React.FC<{
  icon?: string;
  title?: string;
  sub?: string;
  photo?: string;
  pos?: InfoCardPos;
  anim?: ImgAnimation;
  /** Place in a pile in this slot: each card lands a little lower and tilted, over the ones before. */
  pile?: number;
  durationMs: number;
}> = ({ icon, title, sub, photo, pos = "right", anim = "fade", pile, durationMs }) => {
  const theme = useTheme();
  const { width } = useVideoConfig();
  const s = width / 1920;

  const enterAnim: TransitionAnimation = anim === "slide-down" || anim === "slide-up" ? anim : "fade";
  const { style: transitionStyle } = useTransition(durationMs, {
    enterSpring: SPRING.imageSlide,
    enterFrames: 20,
    enter: enterAnim,
    exit: "fade",
    slidePercent: 100,
  });

  // The img verb's left/right/center slot, with the card pushed to the slot's outer edge.
  const slot: React.CSSProperties = {
    position: "absolute",
    top: "15%",
    height: "70%",
    display: "flex",
    alignItems: "center",
    pointerEvents: "none",
    ...(pos === "left"
      ? { left: "5%", width: "42%", justifyContent: "flex-start" }
      : pos === "center"
        ? { left: "5%", width: "90%", justifyContent: "center" }
        : { right: "5%", width: "42%", justifyContent: "flex-end" }),
    ...transitionStyle,
  };

  const card: React.CSSProperties = {
    position: "relative",
    width: CARD.width * s,
    height: CARD.height * s,
    boxSizing: "border-box",
    borderRadius: CARD.radius * s,
    // a piled card is solid, so the cards under it don't show through
    background: pile !== undefined ? theme.panelBg.replace(/[\d.]+\)$/, "1)") : theme.panelBg,
    border: `${CARD.border * s}px solid rgba(255,255,255,0.16)`,
    boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
    color: theme.fg,
    fontFamily: `${theme.font}, -apple-system, "Helvetica Neue", Arial, sans-serif`,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: photo ? "flex-end" : "center",
    gap: CARD.gap * s,
    ...(pile !== undefined
      ? {
          transform: `translate(${(pile % 2 === 0 ? -1 : 1) * 14 * s}px, ${(pile - 2) * 46 * s}px) rotate(${[-5, 4, -2.5, 5, -3.5][pile % 5]}deg)`,
        }
      : {}),
  };

  if (photo) {
    return (
      <div style={slot}>
        <div style={card}>
          <Img
            src={staticFile(photo)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
              objectPosition: "center 22%",
            }}
          />
          {(title !== undefined || icon !== undefined) && (
            <div
              style={{
                position: "relative",
                width: "100%",
                padding: `${40 * s}px 0 ${15 * s}px`,
                textAlign: "center",
                background: "linear-gradient(transparent, rgba(10,14,24,0.9))",
                fontSize: CARD.caption * s,
                fontWeight: 700,
                display: "flex",
                justifyContent: "center",
                alignItems: "center",
                gap: 10 * s,
              }}
            >
              {icon && <Icon icon={icon} size={CARD.caption * s} />}
              {title && <span>{title}</span>}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div style={slot}>
      <div style={card}>
        {icon && <Icon icon={icon} size={CARD.icon * s} />}
        {title && (
          <div style={{ fontSize: CARD.title * s, fontWeight: 700, lineHeight: 1.15, textAlign: "center" }}>
            {title}
          </div>
        )}
        {sub && (
          <div style={{ fontSize: CARD.sub * s, lineHeight: 1.25, textAlign: "center", opacity: 0.95 }}>
            {subSpans(sub).map((span, i) =>
              span.tone ? (
                <span
                  key={i}
                  style={{ color: span.tone === "secondary" ? theme.secondary : theme.accent, fontWeight: 600 }}
                >
                  {span.text}
                </span>
              ) : (
                <span key={i} style={{ color: theme.fg, opacity: 0.6 }}>
                  {span.text}
                </span>
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
};
