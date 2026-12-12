// The native engine: the composition evaluated to a draw list (src/compositor) and drawn by renderer/'s
// studio-render (Rust + Skia). `motion render --engine=native`; Remotion (./remotion.ts) stays the default.
// Takes the same options as remotionRender and writes the same file: H.264 as Remotion's renders are, with the
// composition's sound, so the callers' partial files, .built.json records and splices do not know the difference.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { drawListHeader, evaluateFrame, FPS, sourcesIn } from "../compositor/evaluate";
import { probeSources } from "../compositor/probe";
import { loadMouthTracks } from "../tools/mouth";
import type { Sources } from "../compositor/types";
import type { Composition } from "../types/composition";
import { span } from "../lib/trace";
import { propsFrameCount, remotionRender, type RemotionRenderOptions } from "./remotion";

export type Engine = "remotion" | "native";

/** `--engine=<name>` (or `--engine <name>`), else $STUDIO_ENGINE, else Remotion. */
export function parseEngine(value: string | undefined, env: NodeJS.ProcessEnv = process.env): Engine {
  const v = value ?? env.STUDIO_ENGINE ?? "remotion";
  if (v !== "remotion" && v !== "native") throw new Error(`--engine is remotion or native, not "${v}"`);
  return v;
}

/** renderer/'s binary: $STUDIO_RENDER_BIN, else the release build in the checkout. */
export function nativeBinary(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const bin = env.STUDIO_RENDER_BIN ?? path.join(root, "renderer", "target", "release", "studio-render");
  if (!existsSync(bin))
    throw new Error(
      `the native renderer is not built (${bin}): cd renderer && cargo build --release (renderer/README.md)`,
    );
  return bin;
}

/**
 * The final encode's x264 quality, as ./remotion.ts sets it: 14 for a full-quality render, Remotion's default
 * (18) for --fast.
 */
const crfFor = (fast: boolean | undefined): number => (fast ? 18 : 14);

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
  const sources = known ?? span("probe sources", () => probeSources(sourcesIn(composition).video, publicDir));
  const ctx = { sources, fps: FPS, mouths: loadMouthTracks(composition, publicDir) };
  const contiguous = frames.every((f, i) => i === 0 || f === frames[i - 1] + 1);
  const window = contiguous && frames.length ? { fromFrame: frames[0], toFrame: frames[frames.length - 1] + 1 } : {};
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "w");
  try {
    writeSync(fd, JSON.stringify({ ...drawListHeader(composition, sources, FPS), ...window }) + "\n");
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
  const { unsupported } = drawListHeader(composition, {}, FPS);
  const names = Object.entries(unsupported).map(([c, n]) => `${c} × ${n}`);
  if (names.length) console.warn(`⚠ the native engine does not draw: ${names.join(", ")} (they are left out)`);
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
