// Where a brand's theme, its assets and the shared clips come from (docs/themes.md).
//
// A theme folder holds a Slidev theme (package.json, styles/), the brand's assets (public/: logo, sfx, fonts,
// videos), stock clips (shared/) and render presets (presets.json), each optional. A brand's folder is the first of:
//   1. the project's own: studio.yaml `theme_dir:`, else <project>/theme/
//   2. $STUDIO_THEMES_DIR/<brand>/   (a folder of themes; several folders separated by ":")
//   3. Studio's built-ins, deck/themes/<brand>/   (only `default` ships)
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brandOf, findProjectRoot, isNewLayout, STUDIO_YAML } from "./project";
import { DEFAULT_THEME, THEME_PRESETS } from "./themes";
import type { Theme } from "./types/timeline";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Studio's own themes. */
export const BUILTIN_THEMES = path.join(STUDIO_ROOT, "deck", "themes");
export const DEFAULT_BRAND = "default";

export interface ThemeDir {
  dir: string;
  /** project: the project's own folder; external: from $STUDIO_THEMES_DIR; builtin: ships with Studio */
  source: "project" | "external" | "builtin";
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const expand = (p: string) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);

/** The folders of themes named by $STUDIO_THEMES_DIR. */
export function externalThemesDirs(): string[] {
  return (process.env.STUDIO_THEMES_DIR ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.resolve(expand(d)));
}

/** The project's own theme folder: studio.yaml's `theme_dir:`, else <project>/theme/. */
export function projectThemeDir(projectDir: string | null | undefined): string | undefined {
  if (!projectDir) return undefined;
  if (isNewLayout(projectDir)) {
    const m = /^theme_dir:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/m.exec(
      fs.readFileSync(path.join(projectDir, STUDIO_YAML), "utf-8"),
    );
    const named = m?.[1] ?? m?.[2] ?? m?.[3];
    if (named) {
      const dir = path.resolve(projectDir, expand(named));
      if (!isDir(dir)) throw new Error(`studio.yaml theme_dir: ${named} is not a folder (${dir})`);
      return dir;
    }
  }
  const own = path.join(projectDir, "theme");
  return isDir(own) ? own : undefined;
}

/** A theme by name in the folders of themes: $STUDIO_THEMES_DIR, then the built-ins. */
function namedThemeDir(name: string): ThemeDir | undefined {
  if (!/^[\w.-]+$/.test(name)) return undefined;
  for (const d of externalThemesDirs())
    if (isDir(path.join(d, name))) return { dir: path.join(d, name), source: "external" };
  if (isDir(path.join(BUILTIN_THEMES, name))) return { dir: path.join(BUILTIN_THEMES, name), source: "builtin" };
  return undefined;
}

/** The theme folder of a brand: the project's own, else by name. Nothing when the brand has none anywhere. */
export function findThemeDir(brand: string, projectDir?: string | null): ThemeDir | undefined {
  const own = projectThemeDir(projectDir);
  if (own) return { dir: own, source: "project" };
  return namedThemeDir(brand);
}

export const builtinDefault = (): ThemeDir => ({ dir: path.join(BUILTIN_THEMES, DEFAULT_BRAND), source: "builtin" });

const warned = new Set<string>();
/** The project's brand theme folder; the built-in default (with a warning, once) when the brand has none. */
export function brandThemeDir(projectDir: string): ThemeDir {
  const brand = brandOf(projectDir);
  const found = findThemeDir(brand, projectDir);
  if (found) return found;
  if (!warned.has(brand)) {
    warned.add(brand);
    console.warn(
      `⚠ brand "${brand}" has no theme folder (the project's theme/, $STUDIO_THEMES_DIR/${brand}, or a built-in): using the default theme`,
    );
  }
  return builtinDefault();
}

/** What the project's `brand/` link points at: the brand theme's public/, else the built-in default's. */
export function brandAssetsDir(projectDir: string): string {
  const own = path.join(brandThemeDir(projectDir).dir, "public");
  return isDir(own) ? own : path.join(builtinDefault().dir, "public");
}

/**
 * What the project's `shared/` link points at: the brand theme's shared/, else $STUDIO_SHARED_DIR. Nothing when
 * neither is there: Studio ships no stock clips of its own.
 */
export function sharedClipsDir(projectDir: string): string | undefined {
  const candidates = [
    path.join(brandThemeDir(projectDir).dir, "shared"),
    ...(process.env.STUDIO_SHARED_DIR ? [path.resolve(expand(process.env.STUDIO_SHARED_DIR))] : []),
  ];
  return candidates.find(isDir);
}

// --- Render presets (`> theme <name>`) ---

function readPresets(file: string): Record<string, Theme> {
  if (!fs.existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    throw new Error(`${file}: not JSON (${(err as Error).message})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: expected { "<name>": { … } }`);
  const out: Record<string, Theme> = {};
  for (const [name, fields] of Object.entries(raw as Record<string, unknown>)) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields))
      throw new Error(`${file}: preset "${name}" must be an object of theme fields`);
    out[name] = { ...DEFAULT_THEME, ...(fields as Partial<Theme>) };
  }
  return out;
}

/**
 * Every preset a script of this project can name, the nearer source winning: Studio's own (src/themes.ts), then
 * each theme in the built-ins and $STUDIO_THEMES_DIR, then the brand's theme, then <project>/presets.json.
 */
export function themePresets(projectDir?: string | null): Record<string, Theme> {
  const presets: Record<string, Theme> = { ...THEME_PRESETS };
  for (const root of [BUILTIN_THEMES, ...externalThemesDirs().reverse()]) {
    if (!isDir(root)) continue;
    for (const name of fs.readdirSync(root).sort())
      Object.assign(presets, readPresets(path.join(root, name, "presets.json")));
  }
  if (projectDir) {
    const brand = findThemeDir(brandOf(projectDir), projectDir);
    if (brand) Object.assign(presets, readPresets(path.join(brand.dir, "presets.json")));
    Object.assign(presets, readPresets(path.join(projectDir, "presets.json")));
  }
  return presets;
}

// --- Slidev themes (a deck's `theme: <x>`) ---

/** The name a deck gives a theme folder: its package.json name less `slidev-theme-`. Nothing without a package. */
export function slidevThemeName(themeDir: string): string | undefined {
  try {
    const name = (JSON.parse(fs.readFileSync(path.join(themeDir, "package.json"), "utf-8")) as { name?: string }).name;
    return name?.replace(/^slidev-theme-/, "");
  } catch {
    return undefined;
  }
}

/** The `theme:` of each deck entry in a deck folder (top-level .md headmatter). */
export function deckThemeNames(deckDir: string): string[] {
  const names = new Set<string>();
  let files: string[] = [];
  try {
    files = fs.readdirSync(deckDir).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
  for (const f of files.sort()) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(deckDir, f), "utf-8");
    } catch {
      continue;
    }
    const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
    const m = head && /^theme:\s*["']?([^\s"'#]+)/m.exec(head);
    if (m) names.add(m[1]);
  }
  return [...names];
}

/**
 * The theme folder a deck's `theme: <name>` means, when Studio has one: the project's own folder (it answers to its
 * package name, or to the project's brand), else a theme of that name (or with that package name) in
 * $STUDIO_THEMES_DIR or the built-ins. Nothing for a name that is Slidev's to resolve (`default`, `seriph`, a path).
 */
export function deckThemeDir(name: string, projectDir?: string | null): ThemeDir | undefined {
  const own = projectThemeDir(projectDir);
  if (own && fs.existsSync(path.join(own, "package.json"))) {
    const pkg = slidevThemeName(own);
    if (pkg === name || (!pkg && projectDir && brandOf(projectDir) === name)) return { dir: own, source: "project" };
  }
  const roots: [string, ThemeDir["source"]][] = [
    ...externalThemesDirs().map((d): [string, ThemeDir["source"]] => [d, "external"]),
    [BUILTIN_THEMES, "builtin"],
  ];
  for (const [root, source] of roots) {
    if (!isDir(root)) continue;
    // by package name first, so the built-in `default` folder answers to `studio` and never to Slidev's `default`
    for (const entry of fs.readdirSync(root).sort()) {
      const dir = path.join(root, entry);
      if (slidevThemeName(dir) === name) return { dir, source };
    }
  }
  return undefined;
}

/** The themes from outside Studio that the decks in a folder name: Slidev name → folder. */
export function outsideDeckThemes(deckDir: string): Record<string, string> {
  const projectDir = findProjectRoot(deckDir);
  const out: Record<string, string> = {};
  for (const name of deckThemeNames(deckDir)) {
    const t = deckThemeDir(name, projectDir);
    if (t && t.source !== "builtin") out[name] = fs.realpathSync(t.dir);
  }
  return out;
}

/** The files of a theme folder, sorted, without dotfiles, node_modules or DVC pointers. */
/** A theme's look.yaml (src/look.ts): photo-card and type colours, nothing a deck draws, so not part of a deck's hash
 *  (else a theme's colour change would re-capture its decks). */
export const LOOK_FILE = "look.yaml";

export function themeFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.name.endsWith(".dvc") || e.name === LOOK_FILE)
        continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** A theme folder's content in one hash. Files over 1 MB (brand videos) count by size and time, not bytes. */
export function themeHash(dir: string): string {
  const h = crypto.createHash("sha256");
  for (const p of themeFiles(dir)) {
    const st = fs.statSync(p);
    h.update(path.relative(dir, p));
    if (st.size > 1 << 20) h.update(`${st.size}:${st.mtimeMs}`);
    else h.update(fs.readFileSync(p));
  }
  return h.digest("hex").slice(0, 16);
}

/** The `theme:` a scaffolded deck of this brand starts on: the brand's Slidev theme, else the built-in (`studio`). */
export function scaffoldDeckTheme(brand: string): string {
  const t = namedThemeDir(brand);
  return (t && slidevThemeName(t.dir)) ?? slidevThemeName(builtinDefault().dir) ?? "default";
}
