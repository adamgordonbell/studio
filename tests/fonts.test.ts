import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUNDLED_FONTS_DIR,
  fontsUseBrand,
  parseFontDeclaration,
  readFaceStyle,
  resolveFonts,
  styleFromName,
} from "../src/fonts";
import { BUNDLED_FACES, defaultFonts } from "../src/renderer/fonts/bundled";
import { drawListFonts } from "../src/compositor/fonts";
import { createHash } from "node:crypto";

const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const bundledFile = (f: string) => path.join(BUNDLED_FONTS_DIR, f);

/** A new-layout project with the bundled Montserrat copied under brand-ish and media folders. */
function project(yaml: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-fonts-"));
  writeFileSync(path.join(dir, "studio.yaml"), `name: t\n${yaml}`);
  writeFileSync(path.join(dir, "t.md"), "");
  for (const [to, from] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
    copyFileSync(bundledFile(from), path.join(dir, to));
  }
  return dir;
}
const MONT = {
  "media/fonts/Acme-Regular.ttf": "Montserrat-Regular.ttf",
  "media/fonts/Acme-Bold.ttf": "Montserrat-Bold.ttf",
  "media/fonts/Acme-Black.ttf": "Montserrat-Black.ttf",
};

describe("fonts: the bundled files", () => {
  it("every bundled face is in src/renderer/fonts, with a licence beside it", () => {
    for (const f of BUNDLED_FACES) expect(() => readFileSync(bundledFile(f.file))).not.toThrow();
    for (const l of [
      "OFL-Montserrat.txt",
      "OFL-Inter.txt",
      "OFL-JetBrainsMono.txt",
      "OFL-NotoColorEmoji.txt",
      "OFL-Anton.txt",
    ])
      expect(readFileSync(bundledFile(l), "utf-8")).toMatch(/SIL Open Font License/i);
  });

  it("reads weight and italic from a TrueType file's OS/2 table", () => {
    expect(readFaceStyle(readFileSync(bundledFile("Montserrat-SemiBold.ttf")))).toEqual({ weight: 600, italic: false });
    expect(readFaceStyle(readFileSync(bundledFile("Montserrat-Black.ttf")))).toEqual({ weight: 900, italic: false });
    // compressed: no tables to read, the name says
    expect(readFaceStyle(readFileSync(bundledFile("inter-bold.woff2")))).toBeUndefined();
    expect(styleFromName("AcmeSans-SemiBoldItalic.woff2")).toEqual({ weight: 600, italic: true });
    expect(styleFromName("AcmeSans-ExtraBold.woff2")).toEqual({ weight: 800, italic: false });
    expect(styleFromName("AcmeSans.woff2")).toEqual({ weight: 400, italic: false });
  });
});

describe("fonts: resolution", () => {
  it("no fonts: gives the bundled Montserrat and Inter with their hashes, and the emoji as the fallback", () => {
    const { fonts, fontFallback } = resolveFonts(project(""));
    expect(fonts.map((f) => `${f.family} ${f.weight} ${f.path}`)).toEqual([
      "Montserrat 400 studio:Montserrat-Regular.ttf",
      "Montserrat 500 studio:Montserrat-Medium.ttf",
      "Montserrat 600 studio:Montserrat-SemiBold.ttf",
      "Montserrat 700 studio:Montserrat-Bold.ttf",
      "Montserrat 900 studio:Montserrat-Black.ttf",
      "Inter 600 studio:inter-semibold.woff2",
      "Inter 700 studio:inter-bold.woff2",
      "JetBrains Mono 600 studio:JetBrainsMono-SemiBold.ttf",
      "JetBrains Mono 700 studio:JetBrainsMono-Bold.ttf",
      "JetBrains Mono 800 studio:JetBrainsMono-ExtraBold.ttf",
      "Noto Color Emoji 400 studio:NotoColorEmoji-sbix.ttf",
    ]);
    expect(fonts[3].sha256).toBe(sha(bundledFile("Montserrat-Bold.ttf")));
    expect(fontFallback).toEqual(["Noto Color Emoji"]);
  });

  it("an old composition's defaults (no fonts) are the same files as a compile's", () => {
    const resolved = resolveFonts(project(""));
    expect(defaultFonts().fonts).toEqual(resolved.fonts.map(({ sha256: _, ...f }) => f));
    expect(drawListFonts({ fonts: resolved.fonts, fontFallback: resolved.fontFallback } as never)).toEqual(
      defaultFonts(),
    );
  });

  it("a glob: every file it matches, weights read from each", () => {
    const dir = project("fonts:\n  Acme: media/fonts/Acme-*.ttf\n", MONT);
    const acme = resolveFonts(dir).fonts.filter((f) => f.family === "Acme");
    expect(acme.map((f) => [f.weight, f.style, f.path])).toEqual([
      [400, "normal", "media/fonts/Acme-Regular.ttf"],
      [700, "normal", "media/fonts/Acme-Bold.ttf"],
      [900, "normal", "media/fonts/Acme-Black.ttf"],
    ]);
    expect(acme[1].sha256).toBe(sha(path.join(dir, "media/fonts/Acme-Bold.ttf")));
  });

  it("a weight or style given by hand wins over the file's", () => {
    const dir = project(
      "fonts:\n  Acme:\n    - { path: media/fonts/Acme-Bold.ttf, weight: 800, style: italic }\n",
      MONT,
    );
    const acme = resolveFonts(dir).fonts.filter((f) => f.family === "Acme");
    expect(acme).toMatchObject([{ weight: 800, style: "italic", path: "media/fonts/Acme-Bold.ttf" }]);
  });

  it("a declared family replaces Studio's of the same name", () => {
    const dir = project("fonts:\n  Montserrat: [media/fonts/Acme-Bold.ttf]\n", MONT);
    const mont = resolveFonts(dir).fonts.filter((f) => f.family === "Montserrat");
    expect(mont.map((f) => f.path)).toEqual(["media/fonts/Acme-Bold.ttf"]);
  });

  it("the fallback chain: emoji is the bundled emoji, a declared family can follow it, [] turns it off", () => {
    const dir = project("fonts:\n  Acme: media/fonts/Acme-Regular.ttf\n  fallback: [emoji, Acme]\n", MONT);
    expect(resolveFonts(dir).fontFallback).toEqual(["Noto Color Emoji", "Acme"]);
    const off = resolveFonts(project("fonts:\n  fallback: []\n"));
    expect(off.fontFallback).toEqual([]);
    expect(off.fonts.some((f) => f.family === "Noto Color Emoji")).toBe(false);
  });

  it("stops on what a render could not honour", () => {
    expect(() => resolveFonts(project("fonts:\n  Acme: media/fonts/Nope-*.ttf\n"))).toThrow(/matches no file/);
    expect(() => resolveFonts(project("fonts:\n  Acme: media/fonts/Nope.ttf\n"))).toThrow(/is not there/);
    expect(() => resolveFonts(project("fonts:\n  Acme: ../elsewhere/A.ttf\n"))).toThrow(/outside the project/);
    expect(() => resolveFonts(project("fonts:\n  fallback: [Nope]\n"))).toThrow(/not a declared family/);
    expect(() => resolveFonts(project("fonts:\n  Acme: studio\n"))).toThrow(/no bundled Acme/);
    const two = project("fonts:\n  Acme: [media/fonts/Acme-Bold.ttf, media/fonts/A2.ttf]\n", {
      ...MONT,
      "media/fonts/A2.ttf": "Montserrat-Bold.ttf",
    });
    expect(() => resolveFonts(two)).toThrow(/both 700 normal/);
  });

  it("a brand theme's fonts.yaml, under studio.yaml's", () => {
    const dir = project("fonts:\n  Acme: media/fonts/Acme-Bold.ttf\n", MONT);
    mkdirSync(path.join(dir, "theme"));
    writeFileSync(
      path.join(dir, "theme", "fonts.yaml"),
      "fonts:\n  Acme: media/fonts/Acme-Regular.ttf\n  Brand Serif: brand/fonts/Serif.ttf\n  fallback: []\n",
    );
    mkdirSync(path.join(dir, "brand", "fonts"), { recursive: true });
    copyFileSync(bundledFile("Montserrat-Medium.ttf"), path.join(dir, "brand", "fonts", "Serif.ttf"));
    const { fonts, fontFallback } = resolveFonts(dir);
    expect(fonts.filter((f) => f.family === "Acme").map((f) => f.path)).toEqual(["media/fonts/Acme-Bold.ttf"]);
    expect(fonts.find((f) => f.family === "Brand Serif")).toMatchObject({ weight: 500, path: "brand/fonts/Serif.ttf" });
    expect(fontFallback).toEqual([]);
    expect(fontsUseBrand(dir)).toBe(true);
  });

  it("rejects a malformed block", () => {
    expect(() => parseFontDeclaration(["a"], "studio.yaml")).toThrow(/map of family/);
    expect(() => parseFontDeclaration({ A: [{ path: "x.ttf", weight: "bold" }] }, "studio.yaml")).toThrow(/weight/);
    expect(() => parseFontDeclaration({ A: [{ path: "x.ttf", style: "oblique" }] }, "studio.yaml")).toThrow(/style/);
  });
});
