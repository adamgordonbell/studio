import { continueRender, delayRender } from "remotion";

// Webpack will inline these as data URIs (asset/inline for small files)
// or emit them as files (asset/resource). Either way, we get a usable URL.
import regular from "./fonts/Montserrat-Regular.ttf";
import medium from "./fonts/Montserrat-Medium.ttf";
import semiBold from "./fonts/Montserrat-SemiBold.ttf";
import bold from "./fonts/Montserrat-Bold.ttf";
import black from "./fonts/Montserrat-Black.ttf";
// Inter, for presets that name it ("font": "Inter")
import interSemiBold from "./fonts/inter-semibold.woff2";
import interBold from "./fonts/inter-bold.woff2";

const fontFaces = [
  { family: "Inter", weight: "600", src: interSemiBold },
  { family: "Inter", weight: "700", src: interBold },
  { weight: "400", src: regular },
  { weight: "500", src: medium },
  { weight: "600", src: semiBold },
  { weight: "700", src: bold },
  { weight: "900", src: black },
] as const;

export const fontFamily = "Montserrat";

/** A theme's font, falling back to the bundled Montserrat (a theme font must be installed system-wide). */
export function themeFont(font: string | undefined): string {
  return !font || font === "Montserrat" ? fontFamily : `"${font}", ${fontFamily}`;
}

let loaded = false;

export function ensureFonts(): void {
  if (loaded) return;
  loaded = true;

  if (typeof FontFace === "undefined") return;

  const handle = delayRender("Loading local Montserrat fonts");

  const promises = fontFaces.map((f) => {
    const { weight, src } = f;
    const face = new FontFace("family" in f ? f.family : "Montserrat", `url(${src})`, {
      weight,
      style: "normal",
    });
    return face.load().then((f) => {
      // FontFaceSet.add exists in browsers but is missing from TS DOM lib
      (document.fonts as unknown as { add(f: FontFace): void }).add(f);
    });
  });

  void Promise.all(promises)
    .then(() => {
      continueRender(handle);
    })
    .catch((err: unknown) => {
      console.error("Failed to load local fonts:", err);
      continueRender(handle);
    });
}
