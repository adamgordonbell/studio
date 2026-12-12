import { cancelRender, continueRender, delayRender, staticFile } from "remotion";
import type { FontFile } from "../types/composition";
import { defaultFonts } from "./fonts/bundled";

// Studio's bundled files (fonts/bundled.ts lists them), each by its file name. Webpack emits each as a file and
// gives its URL.
import regular from "./fonts/Montserrat-Regular.ttf";
import medium from "./fonts/Montserrat-Medium.ttf";
import semiBold from "./fonts/Montserrat-SemiBold.ttf";
import bold from "./fonts/Montserrat-Bold.ttf";
import black from "./fonts/Montserrat-Black.ttf";
import interSemiBold from "./fonts/inter-semibold.woff2";
import interBold from "./fonts/inter-bold.woff2";
import emoji from "./fonts/NotoColorEmoji-sbix.ttf";
import monoSemiBold from "./fonts/JetBrainsMono-SemiBold.ttf";
import monoBold from "./fonts/JetBrainsMono-Bold.ttf";
import monoExtraBold from "./fonts/JetBrainsMono-ExtraBold.ttf";

const BUNDLED_URLS: Record<string, string> = {
  "Montserrat-Regular.ttf": regular,
  "Montserrat-Medium.ttf": medium,
  "Montserrat-SemiBold.ttf": semiBold,
  "Montserrat-Bold.ttf": bold,
  "Montserrat-Black.ttf": black,
  "inter-semibold.woff2": interSemiBold,
  "inter-bold.woff2": interBold,
  "NotoColorEmoji-sbix.ttf": emoji,
  "JetBrainsMono-SemiBold.ttf": monoSemiBold,
  "JetBrainsMono-Bold.ttf": monoBold,
  "JetBrainsMono-ExtraBold.ttf": monoExtraBold,
};

/** The caption family, then the composition's fallback chain (set by ensureFonts before anything is drawn).
 *  An ES module binding, so the components that import it read the value ensureFonts gave it. */
export let fontFamily = "Montserrat";
let fallback: string[] = defaultFonts().fontFallback;

const quote = (f: string) => `"${f.replace(/"/g, "")}"`;
const stack = (families: string[]) => [...new Set(families)].map(quote).join(", ");

/** A theme's font, then the bundled Montserrat, then the fallback chain (docs/fonts.md). */
export function themeFont(font: string | undefined): string {
  return stack([...(font && font !== "Montserrat" ? [font] : []), "Montserrat", ...fallback]);
}

/** Where a composition's font file is served: a bundled one from the bundle, a project's from the public dir. */
export function fontUrl(path: string): string {
  if (!path.startsWith("studio:")) return staticFile(path);
  const url = BUNDLED_URLS[path.slice("studio:".length)];
  if (!url) throw new Error(`font ${path}: not one of Studio's bundled fonts`);
  return url;
}

let loaded: string | undefined;

/**
 * Load the composition's font files (`composition.fonts`; Studio's defaults for a composition from before) as
 * @font-face, and set the fallback chain the components' font stacks end with. Once per set of files.
 */
export function ensureFonts(fonts?: Pick<FontFile, "family" | "weight" | "style" | "path">[], chain?: string[]): void {
  const defaults = defaultFonts();
  const faces = fonts ?? defaults.fonts;
  fallback = fonts ? (chain ?? []) : defaults.fontFallback;
  fontFamily = stack(["Montserrat", ...fallback]);
  const key = JSON.stringify(faces);
  if (loaded === key) return;
  loaded = key;

  if (typeof FontFace === "undefined") return;

  const handle = delayRender("Loading the composition's fonts");
  const promises = faces.map((f) =>
    new FontFace(f.family, `url(${fontUrl(f.path)})`, { weight: String(f.weight), style: f.style })
      .load()
      .then((face) => {
        // FontFaceSet.add exists in browsers but is missing from TS DOM lib
        (document.fonts as unknown as { add(f: FontFace): void }).add(face);
      }),
  );
  void Promise.all(promises)
    .then(() => {
      continueRender(handle);
    })
    // a font that does not load must not render as something else
    .catch((err: unknown) => cancelRender(err));
}
