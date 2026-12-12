// Studio's bundled fonts (this folder), each under the SIL OFL with its licence beside it (docs/fonts.md).
// Data only, so both compile (src/fonts.ts) and the Remotion bundle (../font.ts) can read it.

export interface BundledFace {
  family: string;
  weight: number;
  style: "normal" | "italic";
  /** the file in src/renderer/fonts */
  file: string;
}

/** The colour emoji family: Noto Color Emoji, repacked as sbix (scripts/emoji-font-sbix.py). */
export const EMOJI_FAMILY = "Noto Color Emoji";

export const BUNDLED_FACES: readonly BundledFace[] = [
  { family: "Montserrat", weight: 400, style: "normal", file: "Montserrat-Regular.ttf" },
  { family: "Montserrat", weight: 500, style: "normal", file: "Montserrat-Medium.ttf" },
  { family: "Montserrat", weight: 600, style: "normal", file: "Montserrat-SemiBold.ttf" },
  { family: "Montserrat", weight: 700, style: "normal", file: "Montserrat-Bold.ttf" },
  { family: "Montserrat", weight: 900, style: "normal", file: "Montserrat-Black.ttf" },
  // for presets that name it ("font": "Inter")
  { family: "Inter", weight: 600, style: "normal", file: "inter-semibold.woff2" },
  { family: "Inter", weight: 700, style: "normal", file: "inter-bold.woff2" },
  // a caption's code token (CAPTION_CODE_FONT names it first): the caption weights 600, 700 and 900 (→ 800)
  { family: "JetBrains Mono", weight: 600, style: "normal", file: "JetBrainsMono-SemiBold.ttf" },
  { family: "JetBrains Mono", weight: 700, style: "normal", file: "JetBrainsMono-Bold.ttf" },
  { family: "JetBrains Mono", weight: 800, style: "normal", file: "JetBrainsMono-ExtraBold.ttf" },
  { family: EMOJI_FAMILY, weight: 400, style: "normal", file: "NotoColorEmoji-sbix.ttf" },
];

/** The families a project gets with no `fonts:` (the emoji only as the fallback). */
export const DEFAULT_FAMILIES = ["Montserrat", "Inter", "JetBrains Mono"];
/** `fallback:` when a project says nothing; `emoji` stands for EMOJI_FAMILY. */
export const DEFAULT_FALLBACK = ["emoji"];

/** A bundled file as a composition names it. */
export const studioPath = (file: string) => `studio:${file}`;

/** What a composition from before compile wrote `fonts` is drawn in: the defaults, without hashes. */
export function defaultFonts(): {
  fonts: { family: string; weight: number; style: "normal" | "italic"; path: string }[];
  fontFallback: string[];
} {
  const fallback = DEFAULT_FALLBACK.map((f) => (f === "emoji" ? EMOJI_FAMILY : f));
  return {
    fonts: BUNDLED_FACES.filter((f) => DEFAULT_FAMILIES.includes(f.family) || fallback.includes(f.family)).map((f) => ({
      family: f.family,
      weight: f.weight,
      style: f.style,
      path: studioPath(f.file),
    })),
    fontFallback: fallback,
  };
}
