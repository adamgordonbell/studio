// Where a brand's theme, assets, shared clips and presets come from (docs/themes.md): the project's own, then
// $STUDIO_THEMES_DIR, then Studio's built-ins.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DECK_RUNTIME, deckRuntimeHash, linkRuntime, runtimeHash } from "../src/deck/runtime";
import {
  brandAssetsDir,
  brandThemeDir,
  BUILTIN_THEMES,
  deckThemeDir,
  findThemeDir,
  outsideDeckThemes,
  scaffoldDeckTheme,
  sharedClipsDir,
  themeHash,
  themePresets,
} from "../src/theme-dirs";
import { DEFAULT_THEME } from "../src/themes";

const tmp = (name: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `studio-${name}-`)));
function tree(root: string, files: Record<string, string>): string {
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), body);
  }
  return root;
}
const pkg = (name: string) => JSON.stringify({ name: `slidev-theme-${name}`, version: "0.0.0" });
const BUILTIN_DEFAULT = path.join(BUILTIN_THEMES, "default");

describe("theme folders", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.STUDIO_THEMES_DIR;
    delete process.env.STUDIO_SHARED_DIR;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("finds a brand's theme in the project, then $STUDIO_THEMES_DIR, then the built-ins", () => {
    const themes = tree(tmp("themes"), { "acme/public/logo.png": "ext", "default/public/logo.png": "ext-default" });
    const plain = tree(tmp("proj"), { "studio.yaml": "name: x\nbrand: acme\n", "x.md": "" });

    // nothing outside Studio: an unknown brand falls back to the built-in default, with a warning
    expect(findThemeDir("acme", plain)).toBeUndefined();
    expect(brandThemeDir(plain)).toEqual({ dir: BUILTIN_DEFAULT, source: "builtin" });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('brand "acme" has no theme folder'));
    expect(findThemeDir("default", plain)).toEqual({ dir: BUILTIN_DEFAULT, source: "builtin" });

    // $STUDIO_THEMES_DIR beats the built-ins, by name
    process.env.STUDIO_THEMES_DIR = themes;
    expect(brandThemeDir(plain)).toEqual({ dir: path.join(themes, "acme"), source: "external" });
    expect(findThemeDir("default", plain)).toEqual({ dir: path.join(themes, "default"), source: "external" });

    // the project's own theme/ beats both
    const own = tree(tmp("proj"), {
      "studio.yaml": "name: x\nbrand: acme\n",
      "x.md": "",
      "theme/public/logo.png": "own",
    });
    expect(brandThemeDir(own)).toEqual({ dir: path.join(own, "theme"), source: "project" });

    // and studio.yaml's theme_dir: beats theme/
    const named = tree(tmp("proj"), {
      "studio.yaml": "name: x\nbrand: acme\ntheme_dir: looks/acme  # ours\n",
      "x.md": "",
      "theme/public/logo.png": "own",
      "looks/acme/public/logo.png": "named",
    });
    expect(brandThemeDir(named)).toEqual({ dir: path.join(named, "looks/acme"), source: "project" });
    const missing = tree(tmp("proj"), { "studio.yaml": "theme_dir: nope\n", "x.md": "" });
    expect(() => brandThemeDir(missing)).toThrow(/theme_dir: nope is not a folder/);
  });

  it("several folders of themes are searched in order", () => {
    const a = tree(tmp("themes-a"), { "acme/presets.json": "{}" });
    const b = tree(tmp("themes-b"), { "acme/presets.json": "{}", "other/presets.json": "{}" });
    process.env.STUDIO_THEMES_DIR = [a, b].join(path.delimiter);
    expect(findThemeDir("acme")?.dir).toBe(path.join(a, "acme"));
    expect(findThemeDir("other")?.dir).toBe(path.join(b, "other"));
  });

  it("brand/ is the brand theme's public/, else the built-in default's", () => {
    const themes = tree(tmp("themes"), { "acme/public/logo.png": "x", "bare/presets.json": "{}" });
    process.env.STUDIO_THEMES_DIR = themes;
    const acme = tree(tmp("proj"), { "studio.yaml": "brand: acme\n", "x.md": "" });
    expect(brandAssetsDir(acme)).toBe(path.join(themes, "acme", "public"));
    // a theme with no assets of its own, and a brand with no theme at all
    const bare = tree(tmp("proj"), { "studio.yaml": "brand: bare\n", "x.md": "" });
    expect(brandAssetsDir(bare)).toBe(path.join(BUILTIN_DEFAULT, "public"));
    const none = tree(tmp("proj"), { "studio.yaml": "brand: nobody\n", "x.md": "" });
    expect(brandAssetsDir(none)).toBe(path.join(BUILTIN_DEFAULT, "public"));
    // the built-in has the files a video reaches for by default
    for (const f of ["logo.png", "sfx/click.mp3", "sfx/pop.mp3", "sfx/pop-low.mp3", "sfx/whoosh.mp3"])
      expect(fs.existsSync(path.join(BUILTIN_DEFAULT, "public", f)), f).toBe(true);
  });

  it("shared/ is the brand theme's shared/, else $STUDIO_SHARED_DIR, else nothing", () => {
    const themes = tree(tmp("themes"), { "acme/shared/shots/loop.mp4": "x", "bare/presets.json": "{}" });
    const stock = tree(tmp("stock"), { "shots/loop.mp4": "x" });
    process.env.STUDIO_THEMES_DIR = themes;
    const acme = tree(tmp("proj"), { "studio.yaml": "brand: acme\n", "x.md": "" });
    const bare = tree(tmp("proj"), { "studio.yaml": "brand: bare\n", "x.md": "" });
    process.env.STUDIO_SHARED_DIR = stock;
    expect(sharedClipsDir(acme)).toBe(path.join(themes, "acme", "shared"));
    expect(sharedClipsDir(bare)).toBe(stock);
    delete process.env.STUDIO_SHARED_DIR;
    expect(sharedClipsDir(bare)).toBeUndefined();
  });

  it("presets: the project's presets.json, then the brand theme's, then any theme's, then Studio's own", () => {
    const themes = tree(tmp("themes"), {
      "acme/presets.json": JSON.stringify({
        "acme-head": { pipShape: "circle", bg: "#111111" },
        tiktok: { bg: "#222222" },
      }),
      "other/presets.json": JSON.stringify({ "other-look": { font: "Inter" }, "acme-head": { bg: "#999999" } }),
    });
    expect(themePresets().tiktok.accent).toBe("#39E508"); // Studio's own
    expect(themePresets()["acme-head"]).toBeUndefined();
    expect(Object.keys(themePresets())).not.toContain("pulumi-head");
    expect(Object.keys(themePresets())).not.toContain("temporal");

    process.env.STUDIO_THEMES_DIR = themes;
    const acme = tree(tmp("proj"), { "studio.yaml": "brand: acme\n", "x.md": "" });
    const p = themePresets(acme);
    // a preset lists only what it changes; the rest is the base preset
    expect(p["acme-head"]).toEqual({ ...DEFAULT_THEME, pipShape: "circle", bg: "#111111" });
    expect(p.tiktok.bg).toBe("#222222"); // the brand's theme overrides Studio's own
    expect(p["other-look"].font).toBe("Inter"); // a preset of a theme that is not the brand's is still found by name
    // a project of another brand still finds acme-head by name; the brand's own wins a clash
    const other = tree(tmp("proj"), { "studio.yaml": "brand: other\n", "x.md": "" });
    expect(themePresets(other)["acme-head"].bg).toBe("#999999");

    const own = tree(tmp("proj"), {
      "studio.yaml": "brand: acme\n",
      "x.md": "",
      "presets.json": JSON.stringify({ "acme-head": { bg: "#333333" } }),
    });
    expect(themePresets(own)["acme-head"].bg).toBe("#333333");
    fs.writeFileSync(path.join(own, "presets.json"), "[1]");
    expect(() => themePresets(own)).toThrow(/presets\.json: expected/);
  });

  it("a deck's theme: is a theme folder by its package name, or left to Slidev", () => {
    expect(deckThemeDir("studio")).toEqual({ dir: BUILTIN_DEFAULT, source: "builtin" });
    expect(deckThemeDir("default")).toBeUndefined(); // Slidev's stock theme
    expect(deckThemeDir("seriph")).toBeUndefined();
    expect(scaffoldDeckTheme("default")).toBe("studio");
    expect(scaffoldDeckTheme("nobody")).toBe("studio");

    const themes = tree(tmp("themes"), { "acme/package.json": pkg("acme"), "acme/styles/index.ts": "" });
    process.env.STUDIO_THEMES_DIR = themes;
    expect(deckThemeDir("acme")).toEqual({ dir: path.join(themes, "acme"), source: "external" });
    expect(scaffoldDeckTheme("acme")).toBe("acme");

    // the project's own theme answers to its package name, and wins
    const own = tree(tmp("proj"), {
      "studio.yaml": "brand: acme\n",
      "x.md": "",
      "theme/package.json": pkg("acme"),
      "deck/a.md": "---\ntheme: acme\n---\n# a\n",
      "deck/b.md": "---\ntheme: studio\ntitle: b\n---\n# b\n",
      "deck/notes.md": "no headmatter, theme: nothing\n",
    });
    expect(deckThemeDir("acme", own)).toEqual({ dir: path.join(own, "theme"), source: "project" });
    // only themes from outside Studio need bringing into the build
    expect(outsideDeckThemes(path.join(own, "deck"))).toEqual({ acme: path.join(own, "theme") });
  });

  it("a theme's hash follows its files", () => {
    const t = tree(tmp("theme"), { "package.json": pkg("acme"), "styles/base.css": "a{}" });
    const before = themeHash(t);
    expect(themeHash(t)).toBe(before);
    fs.writeFileSync(path.join(t, "styles/base.css"), "a{color:red}");
    expect(themeHash(t)).not.toBe(before);
  });
});

const installed = fs.existsSync(path.join(DECK_RUNTIME, "node_modules", "@slidev", "cli"));

describe.skipIf(!installed)("deck runtime with a theme from outside Studio", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("composes a runtime holding a copy of the theme, and hashes the theme's content", () => {
    const themes = tree(tmp("themes"), {
      "acme/package.json": pkg("acme"),
      "acme/styles/base.css": "a{}",
      "acme/public/logo.png": "png",
      "acme/public/big.mp4.dvc": "outs:\n",
    });
    process.env.STUDIO_THEMES_DIR = themes;
    process.env.STUDIO_CACHE = tmp("cache");
    const deck = tree(tmp("deck"), { "slides.md": "---\ntheme: acme\n---\n# one\n" });

    expect(linkRuntime(deck)).toBe(true);
    const nm = fs.realpathSync(path.join(deck, "node_modules"));
    expect(nm.startsWith(path.join(process.env.STUDIO_CACHE, "deck-runtimes"))).toBe(true);
    // Slidev and the add-on come from the shared install, by link
    expect(fs.realpathSync(path.join(nm, "@slidev"))).toBe(
      fs.realpathSync(path.join(DECK_RUNTIME, "node_modules", "@slidev")),
    );
    // the theme is a real copy (the bundler resolves its imports from where it really is), without DVC pointers
    const copy = path.join(nm, "slidev-theme-acme");
    expect(fs.lstatSync(copy).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(copy, "styles/base.css"), "utf-8")).toBe("a{}");
    expect(fs.existsSync(path.join(copy, "public/logo.png"))).toBe(true);
    expect(fs.existsSync(path.join(copy, "public/big.mp4.dvc"))).toBe(false);

    // editing the theme refreshes the copy and moves the deck's runtime hash
    const before = deckRuntimeHash(deck);
    expect(before).not.toBe(runtimeHash());
    fs.writeFileSync(path.join(themes, "acme/styles/base.css"), "a{color:red}");
    expect(linkRuntime(deck)).toBe(true);
    expect(fs.readFileSync(path.join(copy, "styles/base.css"), "utf-8")).toBe("a{color:red}");
    expect(deckRuntimeHash(deck)).not.toBe(before);

    // the deck moves to a built-in theme: back on the shared install
    fs.writeFileSync(path.join(deck, "slides.md"), "---\ntheme: studio\n---\n# one\n");
    expect(linkRuntime(deck)).toBe(true);
    expect(fs.realpathSync(path.join(deck, "node_modules"))).toBe(
      fs.realpathSync(path.join(DECK_RUNTIME, "node_modules")),
    );
    expect(deckRuntimeHash(deck)).toBe(runtimeHash());
  });
});
