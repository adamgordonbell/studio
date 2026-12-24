// Frame use: how much of the frame a video uses, how often its picture changes, and where there is room.
//
// A lint for layout and pacing, read from the rendered frames alone, so it runs on any video file (a Studio
// render, or someone else's short to compare against). It finds a capture showing a blank panel, a slide that
// leaves half the frame empty, a stretch where nothing changes for too long, and where a caption box or a
// picture-in-picture would cover the least.
//
//   src/tools/helpers/frame-use.py   the measurement (edge share per cell for use, colour per cell for change)
//   this file              finds a script's latest render, and tells the measurement where the head is over
//                          time (from the composition), so a talking head is not counted as a change and a
//                          full-frame head is given a longer hold
//
// It measures emptiness and stillness, not importance: a plain end card scores like a mistake. Read its list,
// then look at the frames (the sheet).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callerPath, resolveExample, UsageError } from "../commands/common";
import { getOutDir } from "../paths";
import { currentScript, isNewLayout } from "../project";
import type { Composition } from "../types/composition";
import { venvPythonOrExit } from "../lib/python";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VIDEO_EXT = /\.(mp4|mov|mkv|webm)$/i;

export interface HeadKey {
  /** seconds into the video from which this box holds */
  t: number;
  /** the head's box as fractions of the frame; w and h are 0 while there is no head */
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RegionKey {
  ms: number;
  box: { x: number; y: number; w: number; h: number } | null;
}

/**
 * Where the head is over time, from a composition: the camera's hole in a deck frame (the pip-region layer's
 * region keys), or the whole frame for a video with no deck frame while the camera is the picture.
 */
export function headTrack(composition: Composition): HeadKey[] {
  const keys: HeadKey[] = [];
  const seen = new Set<number>();
  const pip = composition.layers.find((l) => l.name === "pip-region");
  if (pip) {
    for (const entry of pip.entries) {
      const regionKeys = (entry.props as { regionKeys?: RegionKey[] }).regionKeys ?? [];
      for (const k of regionKeys) {
        if (seen.has(k.ms)) continue;
        seen.add(k.ms);
        keys.push({ t: k.ms / 1000, x: k.box?.x ?? 0, y: k.box?.y ?? 0, w: k.box?.w ?? 0, h: k.box?.h ?? 0 });
      }
    }
    return keys.sort((a, b) => a.t - b.t);
  }
  const video = composition.layers.find((l) => l.name === "video");
  for (const entry of video?.entries ?? []) {
    const full = (entry.props as { layout?: string }).layout === "full";
    keys.push({ t: entry.startMs / 1000, x: 0, y: 0, w: full ? 1 : 0, h: full ? 1 : 0 });
  }
  return keys;
}

/** The newest render of a script: the working copies in its cache and the published ones in <project>/out. */
export function latestRender(projectDir: string): string | undefined {
  const outDir = getOutDir(projectDir);
  const base = isNewLayout(projectDir) ? currentScript(projectDir) : "latest";
  const candidates = [
    path.join(outDir, "output.mp4"),
    path.join(outDir, "output-fast.mp4"),
    path.join(projectDir, "out", `${base}.mp4`),
    path.join(projectDir, "out", `${base}-fast.mp4`),
  ].filter((f) => existsSync(f));
  return candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/**
 *   motion frame-use <example|file.mp4> [--place <name>=<W>,<H>[@x,y;x,y…]]… [--keep-out x,y,w,h]…
 *                    [--every <s>] [--min <share>] [--hold <s>] [--head-hold <s>] [--sheet <file.jpg>]
 *                    [--render <file>] [--json]
 *
 * A script: its newest render, with the head's place over time from the last compile. A file: the frames alone.
 */
export function cmdFrameUse(args: string[]): void {
  const target = args[0];
  if (!target || target.startsWith("--")) throw new UsageError();
  const rest = args.slice(1);
  const take = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v;
  };
  const renderArg = take("--render");
  let sheet = take("--sheet");
  const json = rest.includes("--json");

  let video: string;
  let headFile: string | undefined;
  if (VIDEO_EXT.test(target) && existsSync(callerPath(target))) {
    video = callerPath(target);
  } else {
    const projectDir = resolveExample(target);
    const outDir = getOutDir(projectDir);
    const found = renderArg ? callerPath(renderArg) : latestRender(projectDir);
    if (!found || !existsSync(found)) {
      console.error(`✗ No render to read. Run \`motion render ${target} --fast\` first, or pass --render <file>.`);
      process.exit(1);
    }
    video = found;
    const compositionPath = path.join(outDir, "composition.json");
    if (existsSync(compositionPath)) {
      if (statSync(compositionPath).mtimeMs > statSync(video).mtimeMs + 1000) {
        console.error("⚠ The script was compiled after this render: the head's place may not match the frames.");
      }
      const keys = headTrack(JSON.parse(readFileSync(compositionPath, "utf8")) as Composition);
      if (keys.length) {
        mkdirSync(outDir, { recursive: true });
        headFile = path.join(outDir, "frame-use-head.json");
        writeFileSync(headFile, JSON.stringify(keys));
      }
    }
    if (sheet) sheet = callerPath(sheet);
    if (!sheet && !json) sheet = path.join(outDir, "frame-use.jpg");
  }

  const pyArgs = [path.join(STUDIO_ROOT, "src/tools/helpers/frame-use.py"), video, ...rest];
  if (headFile) pyArgs.push("--head", headFile);
  if (sheet) {
    mkdirSync(path.dirname(path.resolve(sheet)), { recursive: true });
    pyArgs.push("--sheet", path.resolve(sheet));
  }
  if (!json) console.log(path.relative(process.cwd(), video) || video);
  try {
    execFileSync(venvPythonOrExit(STUDIO_ROOT), pyArgs, { stdio: "inherit", maxBuffer: 1 << 28 });
  } catch (err) {
    const status = (err as { status?: number }).status;
    process.exit(typeof status === "number" ? status : 1);
  }
}
