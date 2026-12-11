import React from "react";
import { AbsoluteFill, useVideoConfig } from "remotion";
import { useTheme } from "../ThemeContext";

export type PillIcon = "check" | "cross" | "shield" | "lightning" | "warning" | "rocket";

export const PILL_ICONS: readonly PillIcon[] = ["check", "cross", "shield", "lightning", "warning", "rocket"];

const iconColors: Record<PillIcon, string> = {
  check: "#22c55e",
  cross: "#ef4444",
  shield: "#a855f7",
  lightning: "#3b82f6",
  warning: "#f59e0b",
  rocket: "#a855f7",
};

function IconPath({ icon }: { icon: PillIcon }) {
  switch (icon) {
    case "check":
      return <path d="M5 13l4 4L19 7" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />;
    case "cross":
      return (
        <>
          <path d="M6 6l12 12" stroke="white" strokeWidth="3" strokeLinecap="round" />
          <path d="M18 6L6 18" stroke="white" strokeWidth="3" strokeLinecap="round" />
        </>
      );
    case "shield":
      return <path d="M12 3L4 7v5c0 4.5 3.4 8.3 8 9.4 4.6-1.1 8-4.9 8-9.4V7l-8-4z" fill="white" />;
    case "lightning":
      return <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" fill="white" />;
    case "warning":
      return (
        <path d="M12 4L3 20h18L12 4zm0 6v4m0 2v2" stroke="white" strokeWidth="2" strokeLinecap="round" fill="none" />
      );
    case "rocket":
      return (
        <path
          d="M12 2c-3 4-4 8-4 12h8c0-4-1-8-4-12zm-4 12c-2 1-3 3-3 3l3-1m8-2c2 1 3 3 3 3l-3-1"
          stroke="white"
          strokeWidth="1.5"
          strokeLinecap="round"
          fill="white"
        />
      );
  }
}

/** Inline icon rendered inside the pill next to the text (and as an info-card's named icon). */
export const TitleIcon: React.FC<{ icon: PillIcon; fontSize: number; marginRight?: number }> = ({
  icon,
  fontSize,
  marginRight = fontSize * 0.3,
}) => {
  const size = fontSize * 0.85;

  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        backgroundColor: iconColors[icon],
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        flexShrink: 0,
        marginRight,
      }}
    >
      <svg width={size * 0.55} height={size * 0.55} viewBox="0 0 24 24" fill="none">
        <IconPath icon={icon} />
      </svg>
    </div>
  );
};

/** Positioning styles for the pill container. */
function getPillContainerStyle(pos?: "left" | "right" | "center" | "top", narrow?: boolean): React.CSSProperties {
  const inset = narrow ? 20 : 80;
  switch (pos) {
    case "left":
      return { position: "absolute", top: "50%", left: inset, transform: "translateY(-50%)" };
    case "right":
      return { position: "absolute", top: "50%", right: inset, transform: "translateY(-50%)" };
    case "top":
      return { position: "absolute", top: narrow ? 60 : 90, left: "50%", transform: "translateX(-50%)" };
    default:
      return { position: "absolute", bottom: narrow ? 60 : 120, left: "50%", transform: "translateX(-50%)" };
  }
}

/** Title pill overlay: Rounded pill with bold text.
 *  Supports center (default), left, or right positioning.
 *  Optionally includes a check/cross icon above the pill and a decorative arrow callout. */
export const TitlePill: React.FC<{
  text: string;
  pos?: "left" | "right" | "center" | "top";
  icon?: PillIcon;
}> = ({ text, pos, icon }) => {
  const theme = useTheme();
  const { width } = useVideoConfig();
  const narrow = width < 800;
  const fontSize = narrow ? 38 : 62;
  const pad = narrow ? "20px 36px" : "30px 80px";
  const radius = narrow ? 30 : 50;
  return (
    <AbsoluteFill>
      <div
        style={{
          ...getPillContainerStyle(pos, narrow),
          backgroundColor: theme.titleBg,
          color: theme.titleText,
          fontSize,
          fontFamily: "Montserrat, sans-serif",
          fontWeight: 900,
          padding: pad,
          borderRadius: radius,
          boxShadow: "0 8px 32px rgba(0,0,0,0.4)",
          letterSpacing: "0.08em",
          whiteSpace: narrow ? "normal" : "nowrap",
          textAlign: narrow ? "center" : undefined,
          WebkitFontSmoothing: "antialiased",
          MozOsxFontSmoothing: "grayscale",
          display: "flex",
          alignItems: "center",
          maxWidth: narrow ? width - 40 : undefined,
        }}
      >
        {icon && <TitleIcon icon={icon} fontSize={fontSize} />}
        {text}
      </div>
    </AbsoluteFill>
  );
};
