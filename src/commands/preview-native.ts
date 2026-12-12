// `motion preview --engine=native`: the composition in a native window (renderer/'s studio-preview), drawn by the
// export's own code, playing in real time with its sound. The composition is evaluated to a draw list for every
// frame, against the proxies the preview reads (propsFor); on each recompile the list is written again and the
// window reloads it, keeping the playhead. The window says what the compile is doing through a one-line status
// file. Frame comments (`c` in the window) go to out/preview-comments.jsonl (renderer/README.md § Preview).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sourcesIn } from "../compositor/evaluate";
import { span } from "../lib/trace";
import { getOutDir, publicDirFor } from "../paths";
import { writeDrawList } from "../render/native";
import { previewProxies } from "../render/preview-proxy";
import { propsFrameCount } from "../render/remotion";
import type { Composition } from "../types/composition";
import { resolveExample, ROOT } from "./common";
import { ensurePipeline, propsFor } from "./pipeline";
import { watchProject } from "./preview";

/** renderer/'s preview binary: $STUDIO_PREVIEW_BIN, else the release build in the checkout. */
export function previewBinary(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const bin = env.STUDIO_PREVIEW_BIN ?? path.join(root, "renderer", "target", "release", "studio-preview");
  if (!existsSync(bin))
    throw new Error(
      `the native preview is not built (${bin}): cd renderer && cargo build --release (renderer/README.md)`,
    );
  return bin;
}

export interface NativePreviewOptions {
  /** make and use half-size 8-bit copies of the recordings, for scrubbing (src/render/preview-proxy.ts) */
  previewProxy?: boolean;
  /** draw at this fraction of the composition's size (the export draws at 1) */
  scale?: number;
  /** the window's width in points */
  width?: number;
}

/** The files the window reads, all in the script's out dir. */
function files(outDir: string) {
  return {
    list: path.join(outDir, "preview.drawlist.jsonl"),
    status: path.join(outDir, "preview.status"),
    proxies: path.join(outDir, "preview.proxies.json"),
    timeline: path.join(outDir, "timeline.json"),
  };
}

/**
 * Evaluate the whole composition the preview reads to a draw list, written whole and then renamed over the last,
 * so the window never reads half of one. Returns how long it took, ms.
 */
function writePreviewList(projectDir: string, outDir: string, opts: NativePreviewOptions): number {
  const t0 = Date.now();
  const propsPath = propsFor(projectDir, "proxy");
  const composition = JSON.parse(readFileSync(propsPath, "utf-8")) as Composition;
  const publicDir = publicDirFor(projectDir);
  const f = files(outDir);
  const total = propsFrameCount(propsPath);
  const frames = Array.from({ length: total }, (_, i) => i);
  span("preview draw list", () => {
    writeDrawList(composition, publicDir, frames, `${f.list}.partial`);
  });
  renameSync(`${f.list}.partial`, f.list);
  const proxies = opts.previewProxy
    ? previewProxies(sourcesIn(composition).video, projectDir, outDir, publicDir, { build: true })
    : {};
  writeFileSync(f.proxies, JSON.stringify(proxies, null, 2) + "\n");
  return Date.now() - t0;
}

export function cmdPreviewNative(example: string, opts: NativePreviewOptions = {}): void {
  const projectDir = resolveExample(example);
  const outDir = getOutDir(projectDir);
  const bin = previewBinary(ROOT);
  // With a composition from an earlier compile the window comes up on it right away and the compile runs behind
  // it, as the Remotion preview does. A first run has nothing to show until it compiles.
  const stale = existsSync(path.join(outDir, "composition.json"));
  if (!stale) ensurePipeline(example);
  const f = files(outDir);
  const setStatus = (line: string) => {
    writeFileSync(f.status, line + "\n");
  };
  setStatus("");
  const ms = writePreviewList(projectDir, outDir, opts);
  console.log(`→ draw list: ${f.list} (${ms} ms)`);

  const watch = watchProject(
    example,
    projectDir,
    () => {
      const ms = writePreviewList(projectDir, outDir, opts);
      console.log(`→ recompiled; the window reloads (draw list ${ms} ms)`);
    },
    setStatus,
  );
  const args = [
    ...["--drawlist", f.list, "--public", publicDirFor(projectDir), "--out-dir", outDir],
    ...["--timeline", f.timeline, "--status", f.status, "--proxies", f.proxies],
    ...["--fonts", path.join(ROOT, "src", "renderer", "fonts")],
    ...["--title", `${path.basename(projectDir)} — Studio preview`],
    ...(opts.scale ? ["--scale", String(opts.scale)] : []),
    ...(opts.width ? ["--width", String(opts.width)] : []),
  ];
  const child = spawn(bin, args, { stdio: "inherit", cwd: ROOT });
  if (stale) {
    console.log("→ showing the last compile; compiling now…");
    setStatus("compiling…");
    watch.soon(1500);
  }
  const stop = () => child.kill();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("close", (code) => {
    watch.close();
    rmSync(f.status, { force: true });
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    console.log(`→ comments, if any: ${path.join(outDir, "preview-comments.jsonl")}`);
    process.exitCode = code ?? 0;
  });
}
