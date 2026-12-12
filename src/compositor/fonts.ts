// The draw list header's fonts (docs/fonts.md): the composition's font files, or Studio's defaults for a
// composition from before compile wrote them. The native renderer loads these and no others.
import { defaultFonts } from "../renderer/fonts/bundled";
import type { Composition } from "../types/composition";
import type { DrawListFont } from "./types";

export function drawListFonts(composition: Composition): { fonts: DrawListFont[]; fontFallback: string[] } {
  if (!composition.fonts) return defaultFonts();
  return {
    fonts: composition.fonts.map(({ family, weight, style, path }) => ({ family, weight, style, path })),
    fontFallback: composition.fontFallback ?? [],
  };
}
