// `motion render` (full, --range, --changed) and `motion clip`: the commands that write video into
// the out dir, under the render lock. The frame math and ffmpeg work live in src/render/*.

import { execSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { changedWindows, type Built } from "../changed";
import { compositionFrames, FPS } from "../compositor/frames";
import { getOutDir, publicDirFor } from "../paths";
import { collect } from "./cache";
import { collectBuilt } from "../render/built";
import { acquireRenderLock, RenderLockedError } from "../render/lock";
import { builtPath, finishOutput, partialPath } from "../render/outputs";
import { chooseEngine, NATIVE_PICTURE, renderWith, type Engine } from "../render/native";
import {
  checkCadence,
  describeWindows,
  frameCount,
  keyframes,
  msWindowsToFrames,
  parseRange,
  spliceByCopy,
  spliceByEncode,
  SpliceRangeError,
  streamParams,
  widenToKeyframes,
  type FrameWindow,
} from "../render/splice";
import type { Composition } from "../types/composition";
import { ROOT, resolveExample } from "./common";
import { ensurePipeline, forceCaptions, propsFor, type Reads } from "./pipeline";
import { currentScript, isNewLayout } from "../project";
import { span } from "../lib/trace";
import { loudnessLine, measureLoudness } from "../tools/loudness";

export interface RenderOptions {
  range?: string;
  changed?: boolean;
  fast?: boolean;
  captions?: boolean;
  /**
   * --engine (or $STUDIO_ENGINE). Unset: native, with fallbacks to Remotion (chooseEngine), and a --range or
   * --changed render with what the output was made with
   */
  engine?: Engine;
}

/**
 * Run `fn` holding the example's render lock (out/.render.lock). Another render, re-render or clip
 * of the same example refuses while it runs; the preview's watcher waits for it. The lock is
 * released when fn returns or throws, on process exit, and on Ctrl-C.
 */
export function withRenderLock(example: string, command: string, fn: () => void): void {
  const outDir = getOutDir(resolveExample(example));
  let release: () => void;
  try {
    release = acquireRenderLock(outDir, command);
  } catch (err) {
    if (err instanceof RenderLockedError) {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const onSignal = () => {
    release();
    process.exit(130);
  };
  process.once("exit", release);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    fn();
  } finally {
    release();
    process.off("exit", release);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export function cmdRender(example: string, opts: RenderOptions = {}): void {
  const flags = [
    opts.fast ? "--fast" : "",
    opts.range ? `--range ${opts.range}` : "",
    opts.changed ? "--changed" : "",
    opts.engine ? `--engine=${opts.engine}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  withRenderLock(example, `motion render ${example}${flags ? ` ${flags}` : ""}`, () => {
    if (opts.range || opts.changed) reRender(example, opts);
    else fullRender(example, opts);
  });
  const published = publishLatest(example, opts.fast ?? false);
  // Studio never changes a recording's level, so say what came out (tools/loudness.ts). Never fails the render.
  if (published) console.log(loudnessLine(span("measure loudness", () => measureLoudness(published))).text);
}

/**
 * Put the finished render where a person looks for it: <project>/out/latest.mp4 (latest-fast.mp4
 * for --fast). The cache's output.mp4 stays the working copy that --changed splices into; this is
 * a copy (an APFS clone, so instant and free) that the next render replaces. To keep a version,
 * copy it beside it under its own name.
 */
export function publishLatest(example: string, fast: boolean): string | undefined {
  const outDir = getOutDir(resolveExample(example));
  return publishAs(example, path.join(outDir, fast ? "output-fast.mp4" : "output.mp4"), fast ? "-fast" : "");
}

/** Copy `from` (in the cache) to <project>/out/<script><suffix>.mp4 (latest<suffix>.mp4 in an old-layout project). */
export function publishAs(example: string, from: string, suffix: string): string | undefined {
  const projectDir = resolveExample(example);
  const outDir = getOutDir(projectDir);
  const humanOut = path.join(projectDir, "out");
  if (outDir === humanOut) return undefined; // no git repo: the cache is out/ itself (tests)
  if (!existsSync(from)) return undefined;
  mkdirSync(humanOut, { recursive: true });
  // a new-layout project names the render after its script: demo.md → out/demo.mp4 (src/project.ts)
  const base = isNewLayout(projectDir) ? currentScript(projectDir) : "latest";
  const to = path.join(humanOut, `${base}${suffix}.mp4`);
  const tmp = `${to}.partial`;
  rmSync(tmp, { force: true });
  copyFileSync(from, tmp, constants.COPYFILE_FICLONE);
  renameSync(tmp, to);
  console.log(`→ ${path.relative(process.cwd(), to) || to}`);
  return to;
}

/**
 * What a render of this output reads (commands/pipeline.ts, Reads): a full-quality render the recordings, --fast
 * their proxies. A --range or --changed render splices into an output, and reads what that output was rendered
 * from (its .built.json says), so one output never mixes a proxy's picture with a recording's.
 */
function readsFor(output: string, fast?: boolean): Reads {
  return recordOf(output)?.reads ?? (fast ? "proxy" : "recording");
}

function recordOf(output: string): Built | undefined {
  return existsSync(builtPath(output)) ? (JSON.parse(readFileSync(builtPath(output), "utf-8")) as Built) : undefined;
}

/** The composition a render reads. */
function readComposition(propsPath: string): Composition {
  return JSON.parse(readFileSync(propsPath, "utf-8")) as Composition;
}

/**
 * The engine a --range or --changed render uses: the one asked for, else the one the output it splices into was
 * rendered with, else native (with chooseEngine's fallbacks). An output whose record names no engine was
 * Remotion's (src/changed.ts reads it so), so the first --changed into it with native renders in full. Pieces from two engines are not encoded alike and differ by a rounding step or two
 * at the joins, so --changed with the other engine renders in full (src/changed.ts), and a --range with it
 * re-encodes the whole video around the new piece and leaves the record naming the engine most of it came from.
 */
function engineFor(output: string, asked: Engine | undefined, propsPath: string): Engine {
  return chooseEngine(asked, readComposition(propsPath), { root: ROOT, preferred: recordOf(output)?.engine });
}

/** Render the whole video. Under the lock (cmdRender). */
/** The picture encoding a render records (src/changed.ts): the native renderer's; Remotion's is not recorded. */
const pictureOf = (engine: Engine) => (engine === "native" ? NATIVE_PICTURE : undefined);

export function fullRender(example: string, opts: { fast?: boolean; captions?: boolean; engine?: Engine }): void {
  const reads: Reads = opts.fast ? "proxy" : "recording";
  const { projectDir, outDir, timelinePath } = ensurePipeline(example, { reads });
  if (opts.captions) forceCaptions(outDir, projectDir);
  const engine = chooseEngine(opts.engine, readComposition(propsFor(projectDir, reads)), { root: ROOT });
  const suffix = opts.fast ? "output-fast.mp4" : "output.mp4";
  const outputPath = path.join(outDir, suffix);
  const partial = partialPath(outputPath);
  rmSync(partial, { force: true });
  // What this render is made from, taken before it starts: a compile during a long render rewrites
  // the timeline, and a record taken after would call the stale output current (--changed skips it).
  const built = span("hash inputs", () => ({
    ...collectBuilt(projectDir, outDir, timelinePath),
    reads,
    engine,
    picture: pictureOf(engine),
  }));
  span("render", () => {
    renderWith(engine, {
      output: partial,
      propsPath: propsFor(projectDir, reads),
      publicDir: publicDirFor(projectDir),
      fast: opts.fast,
      cwd: ROOT,
    });
  });
  span("finish output", () => {
    finishOutput(partial, outputPath, built);
  });
  // a full render is a settled state: drop what nothing current uses (commands/cache.ts). Never fails the render.
  try {
    console.log(span("collect cache", () => collect(projectDir)));
  } catch (err) {
    console.warn(`cache: not collected (${(err as Error).message})`);
  }
}

/**
 * Re-render part of the video and splice it into the previous output, frame-exact.
 * --range s-e names the part; --changed works it out from what the output was rendered from.
 * Under the lock (cmdRender).
 */
export function reRender(
  example: string,
  opts: { range?: string; changed?: boolean; fast?: boolean; engine?: Engine },
): void {
  const fast = opts.fast;
  const suffix = fast ? "output-fast.mp4" : "output.mp4";
  const reads = readsFor(path.join(getOutDir(resolveExample(example)), suffix), fast);
  const { projectDir, outDir, timelinePath } = ensurePipeline(example, { reads });
  const output = path.join(outDir, suffix);
  const partial = partialPath(output);
  const splice = path.join(outDir, "splice");

  if (!existsSync(output)) {
    console.error(`✗ No ${output} — run a full render first before re-rendering part of it`);
    process.exit(1);
  }
  const engine = engineFor(output, opts.engine, propsFor(projectDir, reads));
  const composition = JSON.parse(readFileSync(timelinePath, "utf-8")) as Composition;
  const totalFrames = compositionFrames(composition.durationMs);
  const current = { ...collectBuilt(projectDir, outDir, timelinePath), reads, engine, picture: pictureOf(engine) };

  // windows as [first frame, frame after the last)
  let windows: FrameWindow[];
  if (opts.changed) {
    if (!existsSync(builtPath(output))) {
      console.error(`✗ ${suffix} has no record of what it was rendered from — render it in full once`);
      process.exit(1);
    }
    const prev = JSON.parse(readFileSync(builtPath(output), "utf-8")) as Built;
    const changes = changedWindows(prev, current);
    if (changes.full !== undefined) {
      console.log(`→ ${changes.full}: rendering in full`);
      fullRender(example, { fast, engine });
      return;
    }
    if (changes.windows.length === 0) {
      console.log(`✓ Nothing changed since ${suffix} was rendered`);
      return;
    }
    windows = msWindowsToFrames(changes.windows, totalFrames);
  } else {
    try {
      const parsed = parseRange(opts.range!, totalFrames);
      if (parsed.clampedFrom !== undefined) console.log(`⚠ Clamping end to ${(totalFrames / FPS).toFixed(1)}s`);
      windows = [parsed.window];
    } catch (err) {
      if (err instanceof SpliceRangeError) {
        console.error(`✗ ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }
  const span = describeWindows(windows);
  const frames = frameCount(windows);
  console.log(`→ Re-rendering ${span} (${frames} of ${totalFrames} frames)`);

  // Widen each window out to the old output's keyframes, so everything else can be stream-copied
  // rather than re-encoded (the encode of the whole video was most of a small splice's time).
  const parts = widenToKeyframes(windows, keyframes(output), totalFrames);

  const widened = frameCount(parts);
  if (widened > frames)
    console.log(`  widened to the old output's keyframes: ${describeWindows(parts)} (${widened} frames)`);

  execSync(`rm -rf "${splice}"`, { cwd: ROOT });
  mkdirSync(splice, { recursive: true });
  for (const [i, [a, b]] of parts.entries()) {
    const middle = path.join(splice, `middle-${i}.mp4`);
    renderWith(engine, {
      output: middle,
      propsPath: propsFor(projectDir, reads),
      publicDir: publicDirFor(projectDir),
      frames: `${a}-${b - 1}`,
      fast,
      cwd: ROOT,
    });
  }

  // Backup previous output
  const prev = output.replace(".mp4", "-prev.mp4");
  execSync(`cp "${output}" "${prev}"`, { cwd: ROOT });
  const middles = parts.map((_, i) => path.join(splice, `middle-${i}.mp4`));

  // Stream copy needs every piece encoded alike: Remotion's renders are, an output from the
  // re-encode below isn't (a full render puts it back on this path).
  // The splice lands in the partial file and moves into place complete: the previous output stays
  // whole under anything reading it until then.
  const copyable = middles.every((m) => streamParams(m) === streamParams(prev));
  if (copyable) {
    spliceByCopy(prev, middles, parts, totalFrames, splice, partial);
    const bad = checkCadence(partial, totalFrames);
    if (bad) {
      console.log(`⚠ Stream-copy splice ${bad}: re-encoding`);
      spliceByEncode(prev, middles, parts, totalFrames, splice, partial);
    }
  } else {
    console.log(
      "→ The pieces aren't encoded like the output, so the splice re-encodes it all; a full render fixes that",
    );
    spliceByEncode(prev, middles, parts, totalFrames, splice, partial);
  }

  execSync(`rm -rf "${splice}"`, { cwd: ROOT });
  // After --changed the output matches the current build everywhere; after a hand-picked range it
  // may not, so its record stays as it was (and --changed will still redo that range).
  finishOutput(partial, output, opts.changed ? current : undefined);
  console.log(`→ ${output} (spliced ${span}, previous saved as ${suffix.replace(".mp4", "-prev.mp4")})`);
}

/** Render a frame range to out/screenshots/clip-<range>.mp4. Holds the lock. */
export function cmdClip(frames: string, example: string, asked?: Engine): void {
  withRenderLock(example, `motion clip ${frames} ${example}`, () => {
    const { projectDir } = ensurePipeline(example);
    const [first, last] = frames.split("-").map(Number);
    const engine = chooseEngine(asked, readComposition(propsFor(projectDir, "proxy")), {
      root: ROOT,
      windows: [{ fromMs: (first * 1000) / FPS, toMs: ((last + 1) * 1000) / FPS }],
    });
    const outDir = path.join(getOutDir(projectDir), "screenshots");
    mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `clip-${frames}.mp4`);
    const partial = partialPath(outPath);
    rmSync(partial, { force: true });
    renderWith(engine, {
      output: partial,
      propsPath: propsFor(projectDir, "proxy"),
      publicDir: publicDirFor(projectDir),
      frames,
      cwd: ROOT,
    });
    finishOutput(partial, outPath);
    console.log(`→ ${outPath}`);
  });
}
