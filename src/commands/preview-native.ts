// `motion preview --engine=native`: the composition in a native window (renderer/'s studio-preview), drawn by the
// export's own code, playing in real time with its sound. The composition is evaluated to a draw list for every
// frame, against the proxies the preview reads (propsFor); on each recompile only the frames the edit changed are
// evaluated again and sent to the window as a patch it applies while playing (src/render/preview-list.ts). The
// window says what the compile is doing through a one-line status file. Frame comments (`c` in the window) go to
// out/preview-comments.jsonl (renderer/README.md § Preview).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sourcesIn } from "../compositor/evaluate";
import { shapeTitleBlocks } from "../compositor/titles-shape";
import { shapeTypeBlocks } from "../compositor/type-shape";
import { shapeChartBlocks } from "../compositor/chart-shape";
import { span } from "../lib/trace";
import { getOutDir, publicDirFor } from "../paths";
import { nativeBinaryPath } from "../render/native";
import { previewProxies } from "../render/preview-proxy";
import { PreviewList, type PreviewUpdate } from "../render/preview-list";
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
 * Bring the draw list up to the composition the preview reads: the first time every frame, after a recompile only
 * the frames the edit changed, sent to the window as a patch (src/render/preview-list.ts). Returns what it did.
 */
function updatePreviewList(
  list: PreviewList,
  projectDir: string,
  outDir: string,
  opts: NativePreviewOptions,
): PreviewUpdate {
  const propsPath = propsFor(projectDir, "proxy");
  const composition = JSON.parse(readFileSync(propsPath, "utf-8")) as Composition;
  // text the renderer shapes before it is drawn, as a render does (src/render/native.ts): editorial type, photo
  // cards, stat counters, title cards and lower thirds, and charts (docs/charts.md)
  const bin = nativeBinaryPath(ROOT);
  if (existsSync(bin))
    span("shape text", () => {
      const fonts = path.join(ROOT, "src", "renderer", "fonts");
      shapeTypeBlocks(composition, bin, fonts);
      shapeTitleBlocks(composition, bin, fonts);
      shapeChartBlocks(composition, bin, fonts);
    });
  const f = files(outDir);
  const u = span("preview draw list", () => list.update({ composition, decks: {} }));
  const proxies = opts.previewProxy
    ? previewProxies(sourcesIn(composition).video, projectDir, outDir, publicDirFor(projectDir), { build: true })
    : {};
  writeFileSync(f.proxies, JSON.stringify(proxies, null, 2) + "\n");
  return u;
}

/** "patch: 52 frames changed, 1499 of 3365 evaluated; 1255 ms (probe 21 · diff 51 · evaluate 1112 · write 71)" */
function describe(u: PreviewUpdate, total: number): string {
  const what =
    u.kind === "full"
      ? `whole list (${u.reason})`
      : u.kind === "same"
        ? `no frame changed (${u.evaluated} evaluated)`
        : `patch: ${u.changed} frames changed, ${u.evaluated} of ${total} evaluated`;
  const ms = u.ms;
  return `${what}; ${ms.total} ms (probe ${ms.probe} · diff ${ms.diff} · evaluate ${ms.evaluate} · write ${ms.write})`;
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
  const list = new PreviewList(f.list, publicDirFor(projectDir));
  const first = updatePreviewList(list, projectDir, outDir, opts);
  console.log(`→ draw list: ${f.list} (${describe(first, list.frames().length)})`);

  const watch = watchProject(
    example,
    projectDir,
    (compileMs) => {
      const u = updatePreviewList(list, projectDir, outDir, opts);
      console.log(`→ recompiled in ${compileMs} ms; draw list: ${describe(u, list.frames().length)}`);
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
