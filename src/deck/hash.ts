import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DECK_RUNTIME, deckRuntimeHash, linkRuntime } from "./runtime";

// What a deck's render depends on, and so what has to be made again after a change. Everything that decides
// "is this still current?" for a deck is here, built from the same hashes:
//   deckHash          every source of the deck in one hash: what a build of it is kept under
//   deckHashes        the deck's sources, as one global hash and one per slide
//   deckRenderState   the whole deck video: materialize.ts skips the render when it matches the last one
//   segmentKey        one click's captured frames (render.ts keeps them in the deck cache under it)
//   chunkName         one segment's encoded piece of the video
//   deckSources       the files the deck is written in, for the text scans (over.ts, clip.ts)
// `render --changed` reads the per-slide hashes back from the state materialize records (src/render/built.ts).

/**
 * Bump when capture changes what a segment's frames or regions look like, or the render what it writes. The
 * whole-video state and every segment key carry it, so one bump makes all of it again.
 */
export const CAPTURE_VERSION = 19; // 19: a <Hole>'s region is marked as one (RegionBox.hole); 18: a leaving slide's animations stop at the slide change
/** Bump when the chunk encode settings change, so cached chunks are made again (the frames are kept). */
export const CHUNK_VERSION = 1;

/**
 * What a deck renders from, hashed in two parts so an edit invalidates only what it can change:
 *   global  every file in the project (styles, public, setup, layouts…) and the headmatter
 *   slides  one hash per slide, by nav number (slides[n - 1]): its frontmatter and content, and the components
 *           in `components/` it uses (and the ones those use), so editing a component re-renders only the
 *           slides that show it
 * A component used by a file outside `components/` (a layout, a global layer) counts as global.
 * Markdown the deck doesn't import is left out: it is another deck sharing the folder, or notes.
 * Speaker notes are left out (a tool that writes the render's timings into the notes doesn't
 * invalidate the render), and so are files a browser never loads: dotfiles, node_modules, dist,
 * Python and shell tooling, logs.
 */
export interface DeckHashes {
  global: string;
  slides: string[];
  /** where each slide's dependencies came from: the deck's build (the bundler's import graph), or its text */
  deps?: "build" | "text";
}

/**
 * What the deck's build says each slide is made of (studio-deps.json, written by the add-on's Vite plugin,
 * deck/addon/vite.config.ts): for each slide, by nav number, the files it imports and the files those import;
 * and every file of the deck's own that is in the bundle at all.
 */
export interface DeckDeps {
  version: 1;
  slides: Record<string, string[]>;
  modules: string[];
}
export const DEPS_FILE = "studio-deps.json";
/** A build's dependency manifest. undefined: no build, or one made without the add-on, or by a Slidev that names
 *  its modules some other way (the caller then reads dependencies from the deck's text, as before the manifest). */
export function readDeckDeps(buildDir: string | undefined): DeckDeps | undefined {
  if (!buildDir) return undefined;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(buildDir, DEPS_FILE), "utf-8")) as Partial<DeckDeps>;
    if (d.version !== 1 || !d.slides || !Array.isArray(d.modules)) return undefined;
    return d as DeckDeps;
  } catch {
    return undefined;
  }
}

const SKIP_DIRS = new Set(["node_modules", "dist", "__pycache__"]);
const SKIP_EXT = new Set([".py", ".pyc", ".sh", ".log"]);
const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

interface ParsedSlide {
  content: string;
  frontmatter: Record<string, unknown>;
  frontmatterRaw?: string;
}
type ParseSync = (markdown: string, filepath: string) => { slides: ParsedSlide[] };

// The deck's own copy of Slidev's parser, so slides split exactly as Slidev splits them
function deckParser(dir: string): ParseSync | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    const f = path.join(d, "node_modules", "@slidev", "parser", "dist", "core.mjs");
    if (fs.existsSync(f)) return (createRequire(import.meta.url)(f) as { parseSync: ParseSync }).parseSync;
    if (path.dirname(d) === d) return undefined;
  }
}

export interface DeckSlide extends ParsedSlide {
  /** the file the slide's text lives in (the entry, or a file it imports with `src:`) */
  file: string;
}

/**
 * The deck's slides in nav order, with `src:` imports followed the way Slidev follows them: the importing
 * slide's frontmatter is laid over the first imported slide. Hidden and disabled slides are left out (Slidev
 * leaves them out of the nav). Also returns every file read, so the global hash can leave them to the slides.
 */
export function deckSlides(entry: string): { slides: DeckSlide[]; files: Set<string> } | undefined {
  const file = path.resolve(entry);
  linkRuntime(path.dirname(file)); // a bare deck gets its parser from the shared runtime
  const parse = deckParser(path.dirname(file));
  if (!parse) return undefined;
  const files = new Set<string>();
  const load = (f: string, over: Record<string, unknown> | undefined, depth: number): DeckSlide[] => {
    if (depth > 8) throw new Error(`deck: src: imports nest too deep at ${f}`);
    files.add(f);
    const out: DeckSlide[] = [];
    parse(fs.readFileSync(f, "utf-8"), f).slides.forEach((s, i) => {
      const fm = { ...s.frontmatter, ...(i === 0 && over ? over : {}) };
      const src = typeof fm.src === "string" ? fm.src : undefined;
      if (src) {
        const { src: _drop, ...rest } = fm;
        out.push(...load(path.resolve(path.dirname(f), src), rest, depth + 1));
      } else out.push({ ...s, frontmatter: fm, file: f });
    });
    return out;
  };
  const slides = load(file, undefined, 0).filter((s) => !s.frontmatter.hide && !s.frontmatter.disabled);
  return { slides, files };
}

/**
 * The component tags a source names, as PascalCase: <EndCard, <Host …, and the kebab-case spelling Vue also
 * resolves (<end-card). A plain HTML tag comes out as a name no component has.
 */
const tagsIn = (src: string) =>
  new Set(
    [...src.matchAll(/<([A-Za-z][A-Za-z0-9-]*)/g)].map((m) =>
      m[1].replace(/(^|-)([a-z0-9])/g, (_, _dash, c: string) => c.toUpperCase()),
    ),
  );

/** A source that picks a component by a value rather than by a tag Studio can read. */
const DYNAMIC = /<component\b|:is=|v-bind:is=|resolveComponent\(/;

/**
 * `components/**.vue` by tag name, each with a hash of its source and of every component it uses. `used(src)`
 * is the sorted hashes of the components a source names.
 */
function componentIndex(dir: string) {
  const files = new Map<string, string>();
  const find = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) find(p);
      else if (e.name.endsWith(".vue")) files.set(path.basename(e.name, ".vue"), p);
    }
  };
  find(path.join(dir, "components"));
  const src = new Map([...files].map(([name, p]) => [name, fs.readFileSync(p, "utf-8")]));
  const closure = (name: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(name) || !src.has(name)) return seen;
    seen.add(name);
    const body = src.get(name) ?? "";
    for (const t of DYNAMIC.test(body) ? src.keys() : tagsIn(body)) closure(t, seen);
    return seen;
  };
  const hashOf = (name: string) =>
    sha(
      [...closure(name)]
        .sort()
        .map((n) => `${n}:${src.get(n)}`)
        .join("\n"),
    );
  // a component chosen at run time (<component :is="…">) can be any of them: such a source depends on them all
  const named = (source: string) => (DYNAMIC.test(source) ? new Set(src.keys()) : tagsIn(source));
  return {
    paths: new Set(files.values()),
    used: (source: string) =>
      [...named(source)]
        .filter((t) => src.has(t))
        .sort()
        .map((t) => `${t}=${hashOf(t)}`)
        .join(","),
  };
}

/** The deck folder's files a browser can load, in a stable order: no dotfiles, node_modules, tooling or logs. */
export function deckDirFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !SKIP_EXT.has(path.extname(e.name))) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** A slide's own text as it renders: frontmatter and content, without speaker notes or its `sfx:` (sound, placed
 *  by the compiler: it never changes the picture). The merged frontmatter, so a `src:` slide's own keys and its
 *  importer's both count. */
function slideText(s: DeckSlide): string {
  const { sfx: _sfx, ...fm } = s.frontmatter;
  const raw = (s.frontmatterRaw ?? "").replace(/^sfx:.*\n?/m, "");
  return `${JSON.stringify(fm)}\n${raw}\n---\n${s.content}`;
}

/**
 * `buildDir`: the deck's build, for its dependency manifest. With one, a slide's hash is its text and the
 * contents of every file the bundler says it imports, and global is every other file in the deck's folder.
 * Without one (or with a manifest that doesn't fit the deck), dependencies are read from the text: the component
 * tags a slide names.
 */
export function deckHashes(entry: string, buildDir?: string): DeckHashes {
  // the real path: the build names files by theirs, and a deck under a symlink (macOS's /tmp) must match
  const file = fs.realpathSync(path.resolve(entry));
  const dir = path.dirname(file);
  // a deck with no node_modules builds with Studio's shared runtime, so link it before looking for the parser;
  // the add-on and themes it brings are part of what the deck renders from
  const shared = linkRuntime(dir);
  const parsed = deckSlides(file);
  const h = crypto.createHash("sha256");
  if (shared) h.update(`runtime:${deckRuntimeHash(dir)}`);
  const files = deckDirFiles(dir);
  if (!parsed) {
    // the entry file is in global
    for (const p of files) h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    return { global: h.digest("hex").slice(0, 16), slides: [], deps: "text" };
  }
  const { slides } = parsed;
  const manifest = readDeckDeps(buildDir);
  const deps = manifest && Object.keys(manifest.slides).length === slides.length ? manifest : undefined;
  if (manifest && !deps)
    console.warn(
      `warning: deck ${path.basename(file)}: its build lists ${Object.keys(manifest.slides).length} slides, the deck has ` +
        `${slides.length}; reading dependencies from the slides' text instead`,
    );

  if (deps) {
    const owned = new Set(Object.values(deps.slides).flat());
    const fileHash = new Map<string, string>();
    const hashOf = (f: string) => {
      if (!fileHash.has(f)) fileHash.set(f, fs.existsSync(f) ? sha(fs.readFileSync(f)) : "gone");
      return fileHash.get(f)!;
    };
    // other markdown is another deck sharing the folder, or notes
    for (const p of files)
      if (!parsed.files.has(p) && !owned.has(p) && !p.endsWith(".md"))
        h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    h.update(slides[0]?.frontmatterRaw ?? ""); // the headmatter configures every slide
    return {
      global: h.digest("hex").slice(0, 16),
      slides: slides.map((s, i) =>
        sha(
          `${slideText(s)}\n${(deps.slides[String(i + 1)] ?? []).map((f) => `${path.relative(dir, f)}=${hashOf(f)}`).join(",")}`,
        ),
      ),
      deps: "build",
    };
  }

  const components = componentIndex(dir);
  for (const p of files) {
    // components belong to the slides that use them, other markdown to nobody
    if (parsed.files.has(p) || components.paths.has(p) || p.endsWith(".md")) continue;
    const body = fs.readFileSync(p);
    h.update(path.relative(dir, p)).update(body);
    if (/\.(vue|ts|js)$/.test(p)) h.update(components.used(body.toString("utf-8")));
  }
  h.update(slides[0]?.frontmatterRaw ?? ""); // the headmatter configures every slide
  return {
    global: h.digest("hex").slice(0, 16),
    slides: slides.map((s) => sha(`${slideText(s)}\n${components.used(s.content)}`)),
    deps: "text",
  };
}

/**
 * Every source of the deck in one hash: each file in its folder, each slide's text, the runtime. A build is kept
 * under it, so it must not miss anything a build can change with; it is found without a build.
 */
export function deckHash(entry: string): string {
  const file = path.resolve(entry);
  const dir = path.dirname(file);
  const shared = linkRuntime(dir);
  const parsed = deckSlides(file);
  const h = crypto.createHash("sha256");
  // and which checkout's runtime it was built with (over.ts reads a build's add-on components by their path under
  // the add-on, so a build from another checkout would read right too; this keeps builds apart by runtime)
  if (shared) h.update(`runtime:${deckRuntimeHash(dir)}:${fs.realpathSync(DECK_RUNTIME)}`);
  for (const p of deckDirFiles(dir)) {
    // slides count by their text (below), so a speaker-notes edit isn't a new build; other markdown is not the deck's
    if (parsed && (parsed.files.has(p) || p.endsWith(".md"))) continue;
    h.update(path.relative(dir, p)).update(fs.readFileSync(p));
  }
  if (parsed) {
    h.update(parsed.slides[0]?.frontmatterRaw ?? "");
    for (const s of parsed.slides) h.update(slideText(s));
  }
  return h.digest("hex").slice(0, 16);
}

/** Built decks in a deck cache: builds/<deck hash>-<name> */
export const buildsDir = (cacheDir: string) => path.join(cacheDir, "builds");
/** The name a deck's build is kept under. */
export const buildName = (entry: string) => `${deckHash(entry)}-${path.basename(entry, ".md")}`;
/** Where a deck's build is in a deck cache. */
export const buildDirFor = (cacheDir: string, entry: string) => path.join(buildsDir(cacheDir), buildName(entry));

/**
 * The files a deck is written in: every file its slides come from (the entry and what it imports with `src:`)
 * and every component beside it. What the text scans read (over.ts: regions and over content; clip.ts: clips).
 */
export function deckSources(entry: string): string[] {
  const file = path.resolve(entry);
  return [...(deckSlides(file)?.files ?? [file]), ...componentIndex(path.dirname(file)).paths];
}

export interface DeckRenderSettings {
  clicks: unknown;
  durationMs: number;
  width: number;
  height: number;
  query?: string;
}
/**
 * What one deck video was rendered from: the deck, and the clicks and settings. Known without building the deck,
 * so materialize can skip an unchanged deck without doing anything.
 */
export interface DeckRenderState {
  deck: string;
  clicks: string;
}
export function deckRenderState(entry: string, o: DeckRenderSettings): DeckRenderState {
  return {
    deck: deckHash(entry),
    clicks: sha(JSON.stringify([CAPTURE_VERSION, o.clicks, o.durationMs, o.width, o.height, o.query ?? ""])),
  };
}
/** Whether a deck video rendered from `a` is the one `b` would render. */
export const sameDeckRender = (a: Partial<DeckRenderState>, b: DeckRenderState) =>
  a.deck === b.deck && a.clicks === b.clicks;

/** The part of a segment its key is made from (segments.ts's Seg). */
export interface KeySeg {
  click: { slide: number; click: number; face?: { x: number; y: number; w: number; h: number } };
  key?: string;
  frames?: string[];
  /** it went idle within its gap, so the next segment starts from a settled page */
  settled?: boolean;
}

/** What every segment key of one render shares: capture version, deck hash and render settings. */
export function segmentKeyBase(
  hashes: DeckHashes | undefined,
  width: number,
  height: number,
  query: string,
  fps: number,
  over = false,
  behind = false,
): string {
  // a deck with a behind pass (<Behind>) keys apart; one without keys as it always did
  return JSON.stringify([
    CAPTURE_VERSION,
    hashes?.global,
    width,
    height,
    query,
    fps,
    over,
    ...(behind ? ["behind"] : []),
  ]);
}

/**
 * The cache key of segment i. A segment's frames depend on the deck, the render settings (`base`),
 * the state it starts from and goes to (with each state's slide hash, so editing one slide
 * re-captures only the segments that show it or leave it), and how the page entered. A segment that
 * went idle leaves the page settled, so the next one's key doesn't depend on it; one cut short by
 * the next click hands on mid-motion, so the next key chains through it (and its length). Segments
 * before i must already have their key, frames and settled set.
 */
export function segmentKey(base: string, segs: KeySeg[], i: number, hashes?: DeckHashes): string {
  const slideHash = (n: number) => hashes?.slides[n - 1] ?? hashes?.global;
  // the face box a click gives its slide (face-vars.ts); a click without one keys as it always did
  const face = (c: KeySeg["click"]) => (c.face ? `:face=${c.face.x},${c.face.y},${c.face.w},${c.face.h}` : "");
  const prev = segs[i - 1];
  const to = segs[i].click;
  // the first segment of a video that opens on a later slide arrives there from the deck's first slide
  const from = prev
    ? `${prev.click.slide}:${prev.click.click}:${slideHash(prev.click.slide)}${face(prev.click)}`
    : to.slide === 1
      ? "start"
      : `start:${slideHash(1)}`;
  const entry = !prev || prev.settled ? "settled" : `${prev.key}:${prev.frames!.length}`;
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([base, from, `${to.slide}:${to.click}:${slideHash(to.slide)}${face(to)}`, entry]))
    .digest("hex")
    .slice(0, 20);
}

/**
 * A segment's encoded chunk: its frames with the last held to the end of its gap, so the name carries both
 * counts and a timing change re-encodes only the chunks whose gap changed.
 */
export const chunkName = (frames: number, cap: number, ext: string) => `chunk-${CHUNK_VERSION}-${frames}-${cap}.${ext}`;
