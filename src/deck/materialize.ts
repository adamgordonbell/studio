// Materialize: turn a deck track's `slide` / `click` actions into the track's video.
//
// A VIDEO whose source is a Slidev entry file (`VIDEO main ../slides/slides.md`) is a deck. After
// compile has stamped every action with its anchor's time, this folds that deck's slide/click
// actions into absolute states ([{atMs, slide, click}]), and renders the deck to
// out/deck-<name>/<name>.mp4 with src/deck/render.ts (run as src/deck/render-cli.ts). The planner then sees an ordinary video.
//
// Cached: out/deck-<name>/state.json records what the video was rendered from (hash.ts deckRenderState);
// when it matches, nothing runs. When it doesn't, render.ts reuses every captured segment the change
// didn't touch (see its header).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDeckCacheDir } from "../paths";
import type { FlatAction } from "../types/timeline";
import { buildDirFor, deckHashes, deckRenderState, deckSlides, sameDeckRender, type DeckRenderState } from "./hash";
import { behindFileFor, overFileFor } from "./over";

/** Where the face is on the canvas for one click, in % (src/deck/face-vars.ts): `--face-x/y/w/h` on its slide. */
export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DeckClick {
  atMs: number;
  slide: number;
  click: number;
  /** the face box this click's slide is given (a slide that uses the face variables) */
  face?: FaceBox;
}

export const isDeckSrc = (src: string): boolean => path.extname(src).toLowerCase() === ".md";
/** A deck's materialized video (out/deck-<name>[@2x]/<name>.mp4), which the video entries name once it is made. */
export const isDeckVideo = (src: string): boolean =>
  /(^|\/)deck-([^/@]+)(@[\d.]+x)?\/\2\.mp4$/.test(src.replaceAll("\\", "/"));

const fmt = (ms: number) => {
  const s = ms / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
};

/** How long before the cut to a deck a change it opens on fires, so its transition plays off screen. */
export const DECK_SETTLE_MS = 800;
/** A change this soon after the cut still counts as one the deck opens on (same word, give or take). */
const DECK_OPEN_GRACE_MS = 250;

/** When the deck comes on screen: each `active` that shows it (main, or as the PiP) after one that didn't. */
function deckOnsets(actions: FlatAction[], deck: string): number[] {
  const onsets: number[] = [];
  let shown = false;
  for (const a of [...actions].filter((x) => x.verb === "active").sort((x, y) => x.startMs - y.startMs)) {
    const now = a.name === deck || a.pip === deck;
    if (now && !shown) onsets.push(a.startMs + (typeof a.padStart === "number" ? a.padStart : 0)); // when it's on screen
    shown = now;
  }
  return onsets;
}

/** One deck cue as it fires: when (after pad and settle), the state it leaves the deck in, and the action it came from. */
export interface DeckCue extends DeckClick {
  action: FlatAction;
}

/**
 * One deck's slide/click cues in firing order (after pad), each with the absolute state it moves the
 * deck to; cues on the same instant apply in script order. The deck starts on slide 1, click 0. A
 * change the deck opens on (cued on the same word as the cut to it) fires DECK_SETTLE_MS before the
 * cut instead, so the cut lands on the finished slide rather than its transition from the last one.
 * A cue without deck= belongs to the only deck; with several decks it must name one.
 */
/** A deck's slide names and step names (frontmatter `name:` and `steps:`), for cues that use names. */
export interface DeckIndex {
  names: Record<string, number>;
  /** steps[slide - 1][k] = the name of click k */
  steps: (string[] | undefined)[];
  /** exit[slide - 1] = the step the slide plays as it leaves the screen (frontmatter `exit:`) */
  exit: (string | undefined)[];
  /** clicks[slide - 1] = frontmatter `clicks:` */
  clicks: (number | undefined)[];
  /** sfx[slide - 1] = frontmatter `sfx:`, a sound per step name (`in` = arriving on the slide, `*` = any other step) */
  sfx?: (Record<string, string> | undefined)[];
}

/** Read a deck's names. Duplicate slide names are an error; a deck without names gives an empty index. */
export function deckIndex(entry: string): DeckIndex {
  const parsed = deckSlides(entry);
  const index: DeckIndex = { names: {}, steps: [], exit: [], clicks: [], sfx: [] };
  parsed?.slides.forEach((s, i) => {
    const name = s.frontmatter.name;
    if (typeof name === "string") {
      if (name in index.names) throw new Error(`deck ${entry}: two slides are named "${name}"`);
      index.names[name] = i + 1;
    }
    const steps = s.frontmatter.steps;
    index.steps.push(Array.isArray(steps) ? steps.map(String) : undefined);
    index.exit.push(typeof s.frontmatter.exit === "string" ? s.frontmatter.exit : undefined);
    index.clicks.push(typeof s.frontmatter.clicks === "number" ? s.frontmatter.clicks : undefined);
    const sfx = s.frontmatter.sfx;
    index.sfx!.push(
      typeof sfx === "string"
        ? { in: sfx }
        : sfx && typeof sfx === "object"
          ? (sfx as Record<string, string>)
          : undefined,
    );
  });
  return index;
}

/** A deck state by name where the deck names it (release:approve), else by number (9:7). */
export function stateLabel(index: DeckIndex | undefined, slide: number, click: number): string {
  const name = index && Object.keys(index.names).find((n) => index.names[n] === slide);
  const step = index?.steps[slide - 1]?.[click];
  return `${name ?? slide}:${step ?? click}`;
}

const DECK_VERBS = new Set(["slide", "click", "step"]);

export function deckCues(
  actions: FlatAction[],
  deck: string,
  deckNames: string[],
  index: DeckIndex = { names: {}, steps: [], exit: [], clicks: [] },
): DeckCue[] {
  const onsets = deckOnsets(actions, deck);
  const settle = (at: number) => {
    const v = onsets.find((o) => at >= o - DECK_SETTLE_MS && at < o + DECK_OPEN_GRACE_MS);
    return v === undefined ? at : Math.max(0, v - DECK_SETTLE_MS);
  };
  const mine: { at: number; a: FlatAction }[] = [];
  for (const a of actions) {
    if (!DECK_VERBS.has(a.verb)) continue;
    const target = (a.deck as string | undefined) ?? (deckNames.length === 1 ? deckNames[0] : undefined);
    if (!target)
      throw new Error(`${a.verb} at ${fmt(a.startMs)} needs deck=<name>: the script has ${deckNames.length} decks`);
    if (!deckNames.includes(target)) throw new Error(`${a.verb} at ${fmt(a.startMs)}: no deck named "${target}"`);
    const raw = Math.max(0, a.startMs + (a.padStart ?? 0));
    if (target === deck) mine.push({ at: a.noSettle ? raw : settle(raw), a });
  }
  mine.sort((x, y) => x.at - y.at); // stable: ties keep script order

  const where = (a: FlatAction) => `${a.verb} at ${fmt(a.startMs)}`;
  const slideOf = (a: FlatAction): number => {
    const name = a.slideName as string | undefined;
    if (name === undefined) return a.slide as number;
    const n = index.names[name];
    if (n === undefined)
      throw new Error(
        `${where(a)}: no slide named "${name}" (named: ${Object.keys(index.names).join(", ") || "none"})`,
      );
    return n;
  };
  const stepOf = (a: FlatAction, slide: number): number => {
    const steps = index.steps[slide - 1];
    const k = steps?.indexOf(a.stepName as string) ?? -1;
    if (k < 0)
      throw new Error(
        `${where(a)}: slide ${slide} has no step "${a.stepName as string}"` +
          (steps ? ` (steps: ${steps.join(", ")})` : " (it has no steps: frontmatter)"),
      );
    return k;
  };

  let state = { slide: 1, click: 0 };
  return mine.map(({ at, a }) => {
    if (a.verb === "slide") {
      const slide = slideOf(a);
      state = { slide, click: a.stepName === undefined ? (a.click as number) : stepOf(a, slide) };
    } else if (a.verb === "step") state = { slide: state.slide, click: stepOf(a, state.slide) };
    else state = { slide: state.slide, click: state.click + (a.count as number) };
    return { atMs: at, ...state, action: a };
  });
}

/** Fold one deck's cues (deckCues) into the absolute states its video is rendered from. */
export function deckClicks(actions: FlatAction[], deck: string, deckNames: string[], index?: DeckIndex): DeckClick[] {
  const out: DeckClick[] = [{ atMs: 0, slide: 1, click: 0 }];
  for (const { atMs, slide, click } of deckCues(actions, deck, deckNames, index)) {
    const last = out[out.length - 1];
    // cues on one instant collapse into the later state
    if (atMs === last.atMs) out[out.length - 1] = { atMs, slide, click };
    else out.push({ atMs, slide, click });
  }
  return out;
}

export interface MaterializeOptions {
  name: string;
  /** Deck entry file, relative to projectDir */
  src: string;
  projectDir: string;
  outDir: string;
  clicks: DeckClick[];
  durationMs: number;
  width: number;
  height: number;
  /**
   * Device pixels per CSS pixel (the composition's renderScale: 2 for OUTPUT 4k). A scaled capture is kept in
   * its own folder (deck-<name>@2x), so going back to a 1x compile doesn't throw the 4K capture away.
   */
  scale?: number;
  /** Query string for the deck URL (a deck-side switch, e.g. `nocap`) */
  query?: string;
}

/**
 * One run at a time per deck. A preview's recompile and a compile of the same script would otherwise both build
 * the deck (Slidev writes into the deck's folder while it builds, so one fails and leaves its index.html
 * behind, which then counts as a change to the deck) and both capture it. The second waits, then finds the
 * first's work in the cache. A lock whose owner has died, or that is older than any render, is taken over.
 */
function withDeckLock<T>(entry: string, cacheDir: string, run: () => T): T {
  mkdirSync(cacheDir, { recursive: true });
  const lock = path.join(cacheDir, `${path.basename(entry, ".md")}.lock`);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let said = false;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch {
      let stale = true;
      try {
        stale = !alive(Number(readFileSync(lock, "utf-8"))) || Date.now() - statSync(lock).mtimeMs > 3_600_000;
      } catch {
        // gone since: try again
      }
      if (stale) rmSync(lock, { force: true });
      else {
        if (!said) console.log(`→ Waiting for another run that is rendering deck ${path.basename(entry)}`);
        said = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
    }
  }
  try {
    return run();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Render the deck track if its deck or clicks changed. Returns the video's absolute path. */
export function materializeDeck(o: MaterializeOptions): string {
  const entry = path.resolve(o.projectDir, o.src);
  if (!existsSync(entry)) throw new Error(`VIDEO ${o.name}: deck not found: ${entry}`);
  return withDeckLock(entry, getDeckCacheDir(o.projectDir), () => materialize(o, entry));
}

/** Where a deck track's video goes: out/deck-<name>[@<scale>x]/<name>.mp4. */
export const deckVideoPath = (o: Pick<MaterializeOptions, "outDir" | "name" | "scale">): string =>
  path.join(o.outDir, `deck-${o.name}${(o.scale ?? 1) !== 1 ? `@${o.scale}x` : ""}`, `${o.name}.mp4`);

function materialize(o: MaterializeOptions, entry: string): string {
  const scale = o.scale ?? 1;
  const video = deckVideoPath(o);
  const dir = path.dirname(video);
  mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, "state.json");

  // a 1x state is what it always was, so existing renders stay valid
  const state = deckRenderState(entry, scale === 1 ? o : { ...o, width: o.width * scale, height: o.height * scale });
  // a deck that draws over Studio's videos (<Over>) has that alone, with alpha, beside its video
  const over = overFileFor(video);
  const behind = behindFileFor(video);
  if (existsSync(video) && existsSync(statePath)) {
    const old = JSON.parse(readFileSync(statePath, "utf-8")) as Partial<DeckRenderState> & {
      over?: boolean;
      behind?: boolean;
    };
    if (sameDeckRender(old, state) && (!old.over || existsSync(over)) && (!old.behind || existsSync(behind)))
      return video;
  }

  const clicksPath = path.join(dir, "clicks.json");
  writeFileSync(clicksPath, JSON.stringify(o.clicks, null, 1));
  console.log(`→ Rendering deck ${o.name} (${o.clicks.length} states${scale !== 1 ? `, at ${scale}x` : ""})`);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const render = path.join(path.dirname(fileURLToPath(import.meta.url)), "render-cli.ts");
  const args = [
    "tsx",
    render,
    entry,
    clicksPath,
    video,
    "--duration",
    String(o.durationMs / 1000),
    "--size",
    `${o.width}x${o.height}`,
  ];
  if (scale !== 1) args.push("--scale", String(scale));
  const cacheDir = getDeckCacheDir(o.projectDir);
  args.push("--cache-dir", cacheDir);
  if (o.query) args.push("--query", o.query);
  execFileSync("npx", args, { stdio: "inherit", env });
  // the per-slide hashes ride along for `render --changed` (src/render/built.ts)
  const hashes = deckHashes(entry, buildDirFor(cacheDir, entry));
  writeFileSync(
    statePath,
    JSON.stringify({ ...state, ...hashes, over: existsSync(over), behind: existsSync(behind) }, null, 2),
  );
  return video;
}
