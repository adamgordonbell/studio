/**
 * Persistent Remotion bundle for fast still/frame rendering.
 *
 * Stills render from the renderer's cached bundle (src/render/bundle.ts), built once per code change
 * and shared with `render` and `clip`.
 */

import { renderStill, selectComposition } from "@remotion/renderer";
import type { VideoConfig } from "remotion/no-react";
import { readFileSync, existsSync, symlinkSync, rmSync } from "node:fs";
import path from "node:path";
import { publicDirFor } from "./paths";
import { rendererBundle } from "./render/bundle";

/** The renderer's bundle serving this project's files: the cached one (src/render/bundle.ts), else built here. */
async function ensureBundle(publicDir: string): Promise<string> {
  const cached = rendererBundle(publicDir, process.cwd());
  if (cached) return cached;
  // STUDIO_BUNDLE_CACHE=0: bundle WITHOUT the public dir (fast), then symlink it in. The bundler is webpack:
  // loaded only here.
  const { bundle } = await import("@remotion/bundler");
  const bundleDir = await bundle({ entryPoint: path.resolve("src/renderer/index.ts"), publicDir: null });
  const publicInBundle = path.join(bundleDir, "public");
  if (existsSync(publicInBundle)) rmSync(publicInBundle, { recursive: true });
  symlinkSync(publicDir, publicInBundle);
  return bundleDir;
}

/** The REMOTION_ variables, which Remotion's CLI hands to the page and its API does not (src/renderer/SrcVideo.tsx). */
const pageEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => k.startsWith("REMOTION_") && v !== undefined),
  ) as Record<string, string>;

async function getComposition(serveUrl: string, timelinePath: string): Promise<VideoConfig> {
  const inputProps = JSON.parse(readFileSync(timelinePath, "utf-8")) as Record<string, unknown>;
  return selectComposition({
    serveUrl,
    id: "Timeline",
    inputProps,
  });
}

export async function renderStillFast(opts: {
  projectDir: string;
  timelinePath: string;
  frame: number;
  output: string;
  scale?: number;
}): Promise<void> {
  const serveUrl = await ensureBundle(publicDirFor(opts.projectDir));
  const composition = await getComposition(serveUrl, opts.timelinePath);
  await renderStill({
    serveUrl,
    composition,
    output: opts.output,
    frame: opts.frame,
    inputProps: JSON.parse(readFileSync(opts.timelinePath, "utf-8")) as Record<string, unknown>,
    scale: opts.scale,
    envVariables: pageEnv(),
  });
}

export async function renderStillsBatch(opts: {
  projectDir: string;
  timelinePath: string;
  frames: { frame: number; output: string }[];
  scale?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<void> {
  const serveUrl = await ensureBundle(publicDirFor(opts.projectDir));
  const composition = await getComposition(serveUrl, opts.timelinePath);
  const inputProps = JSON.parse(readFileSync(opts.timelinePath, "utf-8")) as Record<string, unknown>;
  let done = 0;

  for (const { frame, output } of opts.frames) {
    await renderStill({
      serveUrl,
      composition,
      output,
      frame,
      inputProps,
      scale: opts.scale,
      envVariables: pageEnv(),
    });
    done++;
    opts.onProgress?.(done, opts.frames.length);
  }
}
