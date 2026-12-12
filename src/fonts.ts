// The font files a project's text is drawn in (docs/fonts.md). studio.yaml's `fonts:` (and its brand theme's
// fonts.yaml) name families and their files; resolveFonts() turns that into the composition's `fonts` (each
// file with its weight, style and sha256) and `fontFallback`. Both renderers load exactly those files.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { brandOf, isNewLayout, STUDIO_YAML } from "./project";
import { BUNDLED_FACES, DEFAULT_FALLBACK, DEFAULT_FAMILIES, EMOJI_FAMILY, studioPath } from "./renderer/fonts/bundled";
import { findThemeDir } from "./theme-dirs";
import type { FontFile } from "./types/composition";

export const BUNDLED_FONTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "renderer", "fonts");

/** One entry of a family's list: a file or glob, optionally with its weight and style given. */
export interface FontItem {
  path: string;
  weight?: number;
  style?: "normal" | "italic";
}
/** A `fonts:` block as written: family → `studio`, a path or glob, or a list of either (or of FontItems). */
export interface FontDeclaration {
  families: Record<string, FontItem[] | "studio">;
  fallback?: string[];
  /** the file it was read from, for errors */
  where: string;
}
export interface ResolvedFonts {
  fonts: FontFile[];
  fontFallback: string[];
}

/** Read a `fonts:` block (the parsed YAML value). `where` names it in errors. */
export function parseFontDeclaration(raw: unknown, where: string): FontDeclaration {
  if (raw == null) return { families: {}, where };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: fonts: is a map of family → files`);
  const families: FontDeclaration["families"] = {};
  let fallback: string[] | undefined;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === "fallback") {
      const list = value == null ? [] : Array.isArray(value) ? value : [value];
      if (!list.every((f) => typeof f === "string"))
        throw new Error(`${where}: fonts.fallback is a list of family names`);
      fallback = list;
      continue;
    }
    if (value === "studio") {
      families[key] = "studio";
      continue;
    }
    const list = Array.isArray(value) ? value : [value];
    families[key] = list.map((v): FontItem => {
      if (typeof v === "string") return { path: v };
      if (v && typeof v === "object" && typeof (v as FontItem).path === "string") {
        const { path: p, weight, style } = v as Record<string, unknown>;
        if (weight !== undefined && (typeof weight !== "number" || weight < 1 || weight > 1000))
          throw new Error(`${where}: fonts.${key}: weight ${JSON.stringify(weight)} is not a number from 1 to 1000`);
        if (style !== undefined && style !== "normal" && style !== "italic")
          throw new Error(`${where}: fonts.${key}: style is normal or italic, not ${JSON.stringify(style)}`);
        return { path: p as string, weight: weight, style: style };
      }
      throw new Error(`${where}: fonts.${key}: each entry is a path, a glob, or { path, weight, style }`);
    });
  }
  return { families, fallback, where };
}

/** The `fonts:` block of a YAML file, or nothing when the file or the block is not there. */
function declarationIn(file: string): FontDeclaration | undefined {
  if (!existsSync(file)) return undefined;
  const doc = parseYaml(readFileSync(file, "utf-8")) as Record<string, unknown> | null;
  if (doc?.fonts === undefined) return undefined;
  return parseFontDeclaration(doc.fonts, file);
}

/** The project's declarations, nearest last: the brand theme's fonts.yaml, then studio.yaml. */
export function fontDeclarations(projectDir: string): FontDeclaration[] {
  if (!isNewLayout(projectDir)) return [];
  const theme = findThemeDir(brandOf(projectDir), projectDir);
  return [
    theme ? declarationIn(path.join(theme.dir, "fonts.yaml")) : undefined,
    declarationIn(path.join(projectDir, STUDIO_YAML)),
  ].filter((d): d is FontDeclaration => !!d);
}

/** Whether a declared font lives under brand/, so compile links the brand theme's public/ in. */
export function fontsUseBrand(projectDir: string): boolean {
  return fontDeclarations(projectDir).some((d) =>
    Object.values(d.families).some((f) => f !== "studio" && f.some((i) => /^\.?\/?brand\//.test(i.path))),
  );
}

// --- Weight and style from the file ---

const WEIGHT_WORDS: [RegExp, number][] = [
  [/hairline|thin/i, 100],
  [/extra-?light|ultra-?light/i, 200],
  [/light/i, 300],
  [/semi-?bold|demi-?bold/i, 600],
  [/extra-?bold|ultra-?bold/i, 800],
  [/black|heavy/i, 900],
  [/bold/i, 700],
  [/medium/i, 500],
];

/** A face's weight and italic flag from its OS/2 table (a .ttf, .otf or the first face of a .ttc). */
export function readFaceStyle(bytes: Buffer): { weight: number; italic: boolean } | undefined {
  let at = 0;
  if (bytes.toString("latin1", 0, 4) === "ttcf") at = bytes.readUInt32BE(12);
  const tag = bytes.toString("latin1", at, at + 4);
  if (!["\0\x01\0\0", "OTTO", "true"].includes(tag)) return undefined; // woff, woff2: compressed
  const n = bytes.readUInt16BE(at + 4);
  for (let i = 0; i < n; i++) {
    const rec = at + 12 + i * 16;
    if (bytes.toString("latin1", rec, rec + 4) !== "OS/2") continue;
    const os2 = bytes.readUInt32BE(rec + 8);
    return { weight: bytes.readUInt16BE(os2 + 4), italic: (bytes.readUInt16BE(os2 + 62) & 1) === 1 };
  }
  return undefined;
}

/** A weight and style from a file name (AcmeSans-SemiBoldItalic.woff2), for a file whose tables are compressed. */
export function styleFromName(file: string): { weight: number; italic: boolean } {
  const name = path.basename(file, path.extname(file));
  const weight = WEIGHT_WORDS.find(([re]) => re.test(name))?.[1] ?? 400;
  return { weight, italic: /italic|oblique/i.test(name) };
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

// --- Resolution ---

const GLOB = /[*?]/;

/** The files a glob names: `*` and `?` in the file name only (brand/fonts/Acme-*.otf), sorted. */
function globFiles(projectDir: string, rel: string, where: string): string[] {
  const dir = path.dirname(rel);
  if (GLOB.test(dir)) throw new Error(`${where}: ${rel}: a wildcard goes in the file name only, not in a folder`);
  const re = new RegExp(
    "^" +
      path
        .basename(rel)
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$",
  );
  const abs = path.join(projectDir, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => re.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

function resolveItem(projectDir: string, family: string, item: FontItem, where: string): FontFile[] {
  const rel = item.path.replace(/^\.\//, "");
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes(".."))
    throw new Error(
      `${where}: fonts.${family}: ${item.path} is outside the project; copy it into the project (media/fonts/) so the renderers can read it`,
    );
  const files = GLOB.test(rel) ? globFiles(projectDir, rel, where) : [rel];
  if (!files.length) throw new Error(`${where}: fonts.${family}: ${item.path} matches no file`);
  return files.map((f) => {
    const abs = path.join(projectDir, f);
    if (!existsSync(abs) || !statSync(abs).isFile())
      throw new Error(`${where}: fonts.${family}: ${f} is not there (${abs})`);
    const read = readFaceStyle(readFileSync(abs)) ?? styleFromName(f);
    return {
      family,
      weight: item.weight ?? read.weight,
      style: item.style ?? (read.italic ? "italic" : "normal"),
      path: f.split(path.sep).join("/"),
      sha256: sha256(abs),
    };
  });
}

function bundled(family: string, where: string): FontFile[] {
  const faces = BUNDLED_FACES.filter((f) => f.family === family);
  if (!faces.length)
    throw new Error(
      `${where}: fonts.${family}: studio has no bundled ${family} (it has ${[...new Set(BUNDLED_FACES.map((f) => f.family))].join(", ")})`,
    );
  return faces.map((f) => ({
    family,
    weight: f.weight,
    style: f.style,
    path: studioPath(f.file),
    sha256: sha256(path.join(BUNDLED_FONTS_DIR, f.file)),
  }));
}

/**
 * What a project's text is drawn in: Studio's defaults (Montserrat, Inter, the emoji fallback) with the theme's
 * and then studio.yaml's declarations laid over them, a family declared nearer replacing the same family. The
 * fallback families' files are included. Throws on a glob that matches nothing, a missing file, a file outside the
 * project, two files for one weight and style, or a fallback naming a family nobody declared.
 */
export function resolveFonts(projectDir: string, declarations = fontDeclarations(projectDir)): ResolvedFonts {
  const where = new Map<string, string>();
  const families = new Map<string, FontItem[] | "studio">(DEFAULT_FAMILIES.map((f) => [f, "studio"]));
  let fallback = DEFAULT_FALLBACK;
  for (const d of declarations) {
    for (const [family, value] of Object.entries(d.families)) {
      families.delete(family); // re-inserted last: the nearer declaration's order
      families.set(family, value);
      where.set(family, d.where);
    }
    if (d.fallback) fallback = d.fallback;
  }
  const fontFallback = fallback.map((f) => (f === "emoji" ? EMOJI_FAMILY : f));
  for (const f of fontFallback)
    if (!families.has(f)) {
      if (!BUNDLED_FACES.some((b) => b.family === f))
        throw new Error(`fonts.fallback: ${f} is not a declared family (declare it under fonts:, or use emoji)`);
      families.set(f, "studio");
    }

  const fonts: FontFile[] = [];
  for (const [family, value] of families) {
    const w = where.get(family) ?? "Studio's defaults";
    const files =
      value === "studio" ? bundled(family, w) : value.flatMap((item) => resolveItem(projectDir, family, item, w));
    const seen = new Map<string, string>();
    for (const f of files) {
      const key = `${f.weight} ${f.style}`;
      const other = seen.get(key);
      if (other && other !== f.path)
        throw new Error(
          `${w}: fonts.${family}: ${other} and ${f.path} are both ${key}; give one a weight (or style) by hand`,
        );
      seen.set(key, f.path);
    }
    const unique = files.filter((f, i) => files.findIndex((g) => g.path === f.path) === i);
    unique.sort((a, b) => a.weight - b.weight || a.style.localeCompare(b.style));
    fonts.push(...unique);
  }
  return { fonts, fontFallback };
}
