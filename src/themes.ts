import type { Theme } from "./types/timeline";

export const DEFAULT_THEME: Theme = {
  fg: "#ffffff",
  bg: "#3D2B5F",
  accent: "#A78BFA",
  secondary: "#7B8CFF",
  primary: "#7B5FB5",
  panelBg: "rgba(20, 30, 50, 0.92)",
  titleBg: "white",
  titleText: "#1a1a1a",
  font: "Montserrat",
};

// Studio's own presets. A brand's presets live with its theme (presets.json in the theme folder, docs/themes.md)
// and are laid over DEFAULT_THEME; themePresets() in src/theme-dirs.ts gathers them for a project.
export const THEME_PRESETS: Record<string, Theme> = {
  cfr: DEFAULT_THEME,
  "pip-square": { ...DEFAULT_THEME, pipShape: "square" },
  "pip-circle": { ...DEFAULT_THEME, pipShape: "circle" },
  // a round PiP cropped in on the head: the face fills it instead of the room
  "pip-head": { ...DEFAULT_THEME, pipShape: "circle", pipZoom: 1.15, seamPunch: 0.12 },
  tiktok: {
    fg: "#ffffff",
    bg: "#3D2B5F",
    accent: "#39E508",
    secondary: "#7B8CFF",
    primary: "#7B5FB5",
    panelBg: "rgba(20, 30, 50, 0.92)",
    titleBg: "white",
    titleText: "#1a1a1a",
    font: "Montserrat",
  },
};
