import React from "react";
import type { ListStyle } from "../../types/timeline";

// Icon registry: maps style names to render functions.
// Currently emoji-as-text; swap entries to SVG when needed.

const STYLE_EMOJI: Record<string, string> = {
  check: "\u2705",
  cross: "\u274C",
};

interface ListIconProps {
  style: ListStyle;
  icon?: string; // per-item override (leading emoji from script)
  size: number;
  accentColor: string;
  secondaryColor: string;
}

export const ListIcon: React.FC<ListIconProps> = ({ style, icon, size, accentColor, secondaryColor }) => {
  const emojiStyle: React.CSSProperties = {
    fontSize: size,
    lineHeight: 1,
    flexShrink: 0,
    fontFamily: '"Noto Color Emoji", "Apple Color Emoji", sans-serif',
  };

  // Per-item icon override takes priority
  if (icon) {
    return <span style={emojiStyle}>{icon}</span>;
  }

  // Style-level emoji icons
  const emoji = STYLE_EMOJI[style];
  if (emoji) {
    return <span style={emojiStyle}>{emoji}</span>;
  }

  // Default: filled bullet circle
  return (
    <div
      style={{
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: "50%",
        background: style === "blur" ? secondaryColor : accentColor,
      }}
    />
  );
};
