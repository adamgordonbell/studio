// The native engine: the composition evaluated to a draw list (src/compositor) and drawn by renderer/'s
// studio-render (Rust + Skia). The default engine; `--engine=remotion` renders with Remotion (./remotion.ts).
// Takes the same options as remotionRender and writes the same file: H.264 as Remotion's renders are, with the
// composition's sound, so the callers' partial files, .built.json records and splices do not know the difference.
// The draw list is made as the native preview's is (./draw-context.ts).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { drawListHeader, evaluateFrame, FPS, SUPPORTED } from "../compositor/evaluate";
import { drawListContext, prepareDraw, QUALITY } from "./draw-context";
import type { Sources } from "../compositor/types";
import type { Composition } from "../types/composition";
import { span } from "../lib/trace";
import { propsFrameCount, remotionRender, type RemotionRenderOptions } from "./remotion";

export type Engine = "remotion" | "native";

/**
 * How the native renderer encodes the picture (renderer/src/encode.rs), recorded in output.built.json: an output
 * whose record says otherwise (one with none was full-range yuvj420p, BT.601) is rendered in full by --changed,
 * since pieces encoded two ways cannot be copied side by side.
 */
export const NATIVE_PICTURE = "yuv420p bt709 tv";

/** `--engine=<name>` (or `--engine <name>`), else $STUDIO_ENGINE, else native. */
export function parseEngine(value: string | undefined, env: NodeJS.ProcessEnv = process.env): Engine {
  const v = value ?? env.STUDIO_ENGINE ?? "native";
  if (v !== "remotion" && v !== "native") throw new Error(`--engine is remotion or native, not "${v}"`);
  return v;
}

/** Where renderer/'s binary is: $STUDIO_RENDER_BIN, else the release build in the checkout. */
export function nativeBinaryPath(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.STUDIO_RENDER_BIN ?? path.join(root, "renderer", "target", "release", "studio-render");
}

/** renderer/'s binary, or an error saying how to build it. */
export function nativeBinary(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const bin = nativeBinaryPath(root, env);
  if (!existsSync(bin))
    throw new Error(
      `the native renderer is not built (${bin}): cd renderer && cargo build --release (renderer/README.md)`,
    );
  return bin;
}

/**
 * The components with no native ops (src/compositor/evaluate.ts, SUPPORTED) and how many entries of each, among
 * the entries that show in any of `windows` (ms, [from, to)), or anywhere when no windows are given.
 */
export function unsupportedComponents(
  composition: Composition,
  windows?: { fromMs: number; toMs: number }[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const layer of composition.layers)
    for (const entry of layer.entries) {
      if (SUPPORTED.has(entry.component)) continue;
      if (windows && !windows.some((w) => entry.startMs < w.toMs && entry.endMs > w.fromMs)) continue;
      out[entry.component] = (out[entry.component] ?? 0) + 1;
    }
  return out;
}

/**
 * What only the native engine draws right in a deck (docs/deck-spec.md § Layers in a hole), among the entries that
 * show in any of `windows`: the `<Behind>` pass, which Remotion draws over the person instead of under, and holes
 * drawn as cut-outs (`<Hole cutout>`), where Remotion shows the camera's whole picture. Empty when there is neither.
 */
export function nativeOnlyDeckLayers(composition: Composition, windows?: { fromMs: number; toMs: number }[]): string[] {
  const shown = (e: { startMs: number; endMs: number }) =>
    !windows || windows.some((w) => e.startMs < w.toMs && e.endMs > w.fromMs);
  let behind = false;
  let cut = false;
  for (const layer of composition.layers)
    for (const e of layer.entries) {
      if (!shown(e)) continue;
      if (layer.name === "deck-behind") behind = true;
      const keys = (e.props as { regionKeys?: { box: { cut?: number } | null }[] }).regionKeys;
      if (keys?.some((k) => (k.box?.cut ?? 0) > 0)) cut = true;
    }
  return [...(behind ? ["a <Behind> pass"] : []), ...(cut ? ["a <Hole cutout>"] : [])];
}

const describeUnsupported = (u: Record<string, number>): string =>
  Object.entries(u)
    .map(([c, n]) => `${c} × ${n}`)
    .join(", ");

export interface ChooseEngineOptions {
  /** the checkout: renderer/ is under it */
  root: string;
  /** only these stretches will be drawn (ms, [from, to)): a clip's frames, a still's frame */
  windows?: { fromMs: number; toMs: number }[];
  /** the engine to use when none was asked for: the one an output being spliced into was rendered with */
  preferred?: Engine;
  env?: NodeJS.ProcessEnv;
  /** the cargo to build renderer/ with (findCargo), or undefined when there is none */
  cargo?: (rendererDir: string) => Cargo | undefined;
  /** build renderer/ (cargo build --release in it) with that cargo; throws when the build fails */
  build?: (rendererDir: string, cargo: Cargo) => void;
  warn?: (line: string) => void;
  log?: (line: string) => void;
}

/**
 * A cargo to run: `command` with `args` before cargo's own arguments; `via` says which one it is. `pathFirst`, when
 * set, goes first on PATH for the build: rustup (1.28 on) no longer puts the toolchain there, so cargo would find
 * Homebrew's older rustc on PATH before rustup's rustc proxy, which honours the pin.
 */
export interface Cargo {
  command: string;
  args: string[];
  via: string;
  pathFirst?: string;
}

/** The toolchain renderer/rust-toolchain.toml pins (its `channel`), or undefined. */
export function toolchainPin(rendererDir: string): string | undefined {
  try {
    return /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(rendererDir, "rust-toolchain.toml"), "utf-8"))?.[1];
  } catch {
    return undefined;
  }
}

export interface FindCargoOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** whether a command runs from PATH */
  onPath?: (command: string) => boolean;
  exists?: (file: string) => boolean;
}

const runsFromPath = (command: string): boolean => spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

/**
 * The cargo that builds renderer/ with the toolchain it pins. A cargo that is not rustup's (Homebrew's, often first
 * on PATH) ignores rust-toolchain.toml, and the build fails on its older Rust. So, in order:
 * - rustup (on PATH, or in $CARGO_HOME/bin): `rustup run --install <pin> cargo`;
 * - rustup's cargo proxy, $CARGO_HOME/bin/cargo (~/.cargo/bin/cargo), which reads the pin itself;
 * - the cargo on PATH, whatever it is.
 */
export function findCargo(rendererDir: string, o: FindCargoOptions = {}): Cargo | undefined {
  const env = o.env ?? process.env;
  const onPath = o.onPath ?? runsFromPath;
  const exists = o.exists ?? existsSync;
  const binDir = path.join(env.CARGO_HOME ?? path.join(o.home ?? os.homedir(), ".cargo"), "bin");
  const pin = toolchainPin(rendererDir);
  const rustup = onPath("rustup") ? "rustup" : exists(path.join(binDir, "rustup")) ? path.join(binDir, "rustup") : "";
  if (rustup && pin)
    return {
      command: rustup,
      args: ["run", "--install", pin, "cargo"],
      via: `rustup run ${pin} cargo`,
      pathFirst: binDir,
    };
  const proxy = path.join(binDir, "cargo");
  if (exists(proxy)) return { command: proxy, args: [], via: proxy, pathFirst: binDir };
  if (onPath("cargo")) return { command: "cargo", args: [], via: "the cargo on PATH (not rustup's)" };
  return undefined;
}

/** The environment a build with `cargo` runs in: its pathFirst, if any, first on PATH. */
export function cargoEnv(cargo: Cargo, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!cargo.pathFirst) return env;
  return { ...env, PATH: env.PATH ? `${cargo.pathFirst}${path.delimiter}${env.PATH}` : cargo.pathFirst };
}

const cargoBuild = (rendererDir: string, cargo: Cargo): void => {
  execFileSync(cargo.command, [...cargo.args, "build", "--release"], {
    cwd: rendererDir,
    stdio: "inherit",
    env: cargoEnv(cargo),
  });
};

const INSTALL_RUSTUP =
  "install rustup (https://rustup.rs), then cd renderer && cargo build --release (renderer/README.md)";

/**
 * The engine a render, clip or still uses.
 *
 * Asked for (`--engine`, $STUDIO_ENGINE): that engine. An explicit native fails here when the binary is missing,
 * with the instruction to build it, and draws a composition's unsupported components by leaving them out (the
 * render warns, naming them).
 *
 * Not asked for: native (or `preferred`, the engine of the output a --range or --changed splices into), with two
 * fallbacks to Remotion, each with a warning:
 * - the frames to draw use a component with no native ops (cards, panels, title pills…), so a default render never
 *   comes out missing a layer;
 * - the binary is not built and cannot be: with a cargo (findCargo: rustup's first, as renderer/ pins its toolchain
 *   in rust-toolchain.toml) it is built once; without one, or when the build fails, the render goes to Remotion.
 */
export function chooseEngine(asked: Engine | undefined, composition: Composition, o: ChooseEngineOptions): Engine {
  const warn =
    o.warn ??
    ((line: string) => {
      console.warn(line);
    });
  const engine = pickEngine(asked, composition, { ...o, warn });
  // Remotion has no person matte: a deck's behind pass comes out over the person and a cut-out hole shows the room
  const nativeOnly = engine === "remotion" ? nativeOnlyDeckLayers(composition, o.windows) : [];
  if (nativeOnly.length)
    warn(
      `⚠ Remotion does not draw ${nativeOnly.join(" or ")} (the deck's layers behind the person): it draws the ` +
        `behind pass over the person and the camera's whole picture in a cut-out hole. Render with --engine=native.`,
    );
  return engine;
}

function pickEngine(asked: Engine | undefined, composition: Composition, o: ChooseEngineOptions): Engine {
  const env = o.env ?? process.env;
  const warn = o.warn!;
  const log =
    o.log ??
    ((line: string) => {
      console.log(line);
    });
  if (asked === "remotion") return "remotion";
  if (asked === "native") {
    nativeBinary(o.root, env);
    return "native";
  }
  if ((o.preferred ?? "native") === "remotion") return "remotion";

  const unsupported = unsupportedComponents(composition, o.windows);
  if (Object.keys(unsupported).length) {
    warn(
      `⚠ the native engine does not draw ${describeUnsupported(unsupported)}: rendering with Remotion ` +
        `(--engine=native renders without them)`,
    );
    return "remotion";
  }

  const bin = nativeBinaryPath(o.root, env);
  if (existsSync(bin)) return "native";
  if (env.STUDIO_RENDER_BIN) {
    warn(`⚠ STUDIO_RENDER_BIN names ${bin}, which is not there: rendering with Remotion`);
    return "remotion";
  }
  const rendererDir = path.join(o.root, "renderer");
  const cargo = (o.cargo ?? ((d: string) => findCargo(d, { env })))(rendererDir);
  if (!cargo) {
    warn(
      `⚠ the native renderer is not built and there is no cargo: rendering with Remotion. To build it: ${INSTALL_RUSTUP}`,
    );
    return "remotion";
  }
  log(`→ the native renderer is not built: building it once with ${cargo.via} (cargo build --release; minutes)`);
  try {
    (o.build ?? cargoBuild)(rendererDir, cargo);
  } catch (err) {
    warn(
      `⚠ the native renderer did not build with ${cargo.via} (${(err as Error).message.split("\n")[0]}): ` +
        `rendering with Remotion. To build it: ${INSTALL_RUSTUP}`,
    );
    return "remotion";
  }
  if (existsSync(bin)) return "native";
  warn(`⚠ cargo build finished but ${bin} is not there: rendering with Remotion`);
  return "remotion";
}

/**
 * The final encode's x264 quality, as ./remotion.ts sets it: 14 for a full-quality render, Remotion's default
 * (18) for --fast.
 */
const crfFor = (fast: boolean | undefined): number => (fast ? 18 : 14);

/**
 * The final encode's encoder: $STUDIO_ENCODER (x264 | vt | lossless), else VideoToolbox on Apple silicon and x264
 * elsewhere. On an M5 Pro, `vt` against x264 crf 14: a 4K render 22 → 15 s, a --range splice 11 → 4 s (a keyframe
 * every 0.4 s, so a range barely widens), the CPU left free; SSIM 0.994 against the x264 render, files ~45% larger
 * at 4K. STUDIO_ENCODER=x264 for x264's smaller file. A splice into an output made with the other encoder re-encodes
 * once (./splice.ts compares the streams). $STUDIO_DECODE (ffmpeg | vt) picks studio-render's decoder.
 */
export function encoderFor(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  arch = process.arch,
): string {
  const set = env.STUDIO_ENCODER;
  if (set) return set; // "" is not set
  return platform === "darwin" && arch === "arm64" ? "vt" : "x264";
}

const codecArgs = (env: NodeJS.ProcessEnv = process.env): string[] => [
  "--encoder",
  encoderFor(env),
  ...(env.STUDIO_DECODE ? ["--decode", env.STUDIO_DECODE] : []),
];

/**
 * Write the draw list of `frames` (any frames, in the order given) to `file`: the header, then a line per frame.
 * `fromFrame`/`toFrame` in the header are the window the list covers when it is one run of frames: the renderer
 * mixes that window's sound.
 */
export function writeDrawList(
  composition: Composition,
  publicDir: string,
  frames: number[],
  file: string,
  /** each source's size and rate, in place of reading them with ffprobe */
  known?: Sources,
): void {
  const ctx = drawListContext(composition, publicDir, { sources: known });
  const contiguous = frames.every((f, i) => i === 0 || f === frames[i - 1] + 1);
  const window = contiguous && frames.length ? { fromFrame: frames[0], toFrame: frames[frames.length - 1] + 1 } : {};
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "w");
  try {
    writeSync(fd, JSON.stringify({ ...drawListHeader(composition, ctx.sources, FPS), ...window }) + "\n");
    // in batches: a long composition is tens of thousands of lines
    let batch = "";
    for (const f of frames) {
      batch += JSON.stringify(evaluateFrame(composition, f, ctx)) + "\n";
      if (batch.length > 1 << 20) {
        writeSync(fd, batch);
        batch = "";
      }
    }
    if (batch) writeSync(fd, batch);
  } finally {
    closeSync(fd);
  }
}

function warnUnsupported(composition: Composition): void {
  const unsupported = unsupportedComponents(composition);
  if (Object.keys(unsupported).length)
    console.warn(`⚠ the native engine does not draw: ${describeUnsupported(unsupported)} (they are left out)`);
}

/**
 * A review render's settings: the frame number, time and timecode (and the script's words, from the timeline)
 * burned into a band under each frame (renderer/src/overlay.rs), at a size and quality for watching anywhere.
 */
export interface ReviewStamp {
  timeline?: string;
  /** output px per layout px (0.5: 540p from 1080p) */
  scale: number;
  crf: number;
}

/** Render the composition to o.output with the native engine. Same contract as remotionRender. */
export function nativeRender(o: RemotionRenderOptions, review?: ReviewStamp): void {
  const propsPath = path.resolve(o.cwd, o.propsPath);
  const output = path.resolve(o.cwd, o.output);
  const publicDir = path.resolve(o.cwd, o.publicDir);
  const composition = JSON.parse(readFileSync(propsPath, "utf-8")) as Composition;
  const [first, last] = o.frames ? o.frames.split("-").map(Number) : [0, propsFrameCount(propsPath) - 1];
  const frames = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const bin = nativeBinary(o.cwd);
  warnUnsupported(composition);
  // the text shaped, and the final person matte level made once (docs/layers.md § Quality): the matte is the only
  // thing a full render prepares that a fast one, a still and the preview do not (./draw-context.ts QUALITY)
  const fontsDir = path.join(o.cwd, "src", "renderer", "fonts");
  prepareDraw(composition, publicDir, o.fast ? QUALITY.fast : QUALITY.render, { bin, fontsDir });

  const list = `${output}.drawlist.jsonl`;
  span("draw list", () => {
    writeDrawList(composition, publicDir, frames, list);
  });
  try {
    span("studio-render", () =>
      execFileSync(
        bin,
        [
          "--drawlist",
          list,
          "--public",
          publicDir,
          "--out",
          output,
          "--fonts",
          path.join(o.cwd, "src", "renderer", "fonts"),
          "--crf",
          String(review?.crf ?? crfFor(o.fast)),
          ...(review ? ["--scale", String(review.scale)] : o.fast ? ["--scale", "0.5"] : []),
          ...(review ? ["--stamp", ...(review.timeline ? ["--timeline", review.timeline] : [])] : []),
          ...codecArgs(),
        ],
        { stdio: "inherit", cwd: o.cwd },
      ),
    );
  } finally {
    rmSync(list, { force: true });
  }
}

/**
 * Frames as PNGs, one studio-render run for all of them. At the layout's size (as Remotion's stills are: a
 * composition with renderScale 2 still gives a 1080p still) unless `scale` says otherwise.
 */
export function nativeStills(o: {
  propsPath: string;
  publicDir: string;
  frames: { frame: number; output: string }[];
  scale?: number;
  cwd: string;
}): void {
  if (!o.frames.length) return;
  const composition = JSON.parse(readFileSync(o.propsPath, "utf-8")) as Composition;
  const bin = nativeBinary(o.cwd);
  warnUnsupported(composition);
  const dir = `${o.frames[0].output}.native-stills`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const list = path.join(dir, "drawlist.jsonl");
  prepareDraw(composition, o.publicDir, QUALITY.still, { bin, fontsDir: path.join(o.cwd, "src", "renderer", "fonts") });
  // in time order: each source then decodes forward
  const order = [...new Set(o.frames.map((f) => f.frame))].sort((a, b) => a - b);
  writeDrawList(composition, o.publicDir, order, list);
  try {
    execFileSync(
      bin,
      [
        "--drawlist",
        list,
        "--public",
        o.publicDir,
        "--png-dir",
        dir,
        "--fonts",
        path.join(o.cwd, "src", "renderer", "fonts"),
        "--scale",
        String((o.scale ?? 1) / (composition.renderScale ?? 1)),
      ],
      { stdio: "inherit", cwd: o.cwd },
    );
    const landed = new Set<number>();
    for (const { frame, output } of o.frames) {
      const png = path.join(dir, `frame-${String(frame).padStart(6, "0")}.png`);
      mkdirSync(path.dirname(output), { recursive: true });
      // the same frame asked for twice: the second is a copy of the first's file
      if (landed.has(frame)) continue;
      renameSync(png, output);
      landed.add(frame);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Render with the engine named. */
export function renderWith(engine: Engine, o: RemotionRenderOptions): void {
  if (engine === "native") nativeRender(o);
  else {
    warnNativeOnly(path.resolve(o.cwd, o.propsPath));
    remotionRender(o);
  }
}

/** studio.yaml effects (a look, teeth) are drawn by the native engine only (docs/effects.md): say so on Remotion. */
function warnNativeOnly(propsPath: string): void {
  const props = readFileSync(propsPath, "utf-8");
  const named = ['"look":', '"teeth":'].filter((k) => props.includes(k)).map((k) => k.slice(1, -2));
  if (named.length)
    console.warn(
      `⚠ effects ${named.join(" and ")} are drawn by the native engine only: Remotion leaves them out (--engine=native)`,
    );
}
