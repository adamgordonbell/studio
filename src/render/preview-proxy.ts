// Preview proxies: a half-size, 8-bit copy of each recording the native preview plays, made only when asked for
// (`motion preview --engine=native --preview-proxy`), for scrubbing. The proxy Studio already keeps
// (src/compiler/proxies.ts) is 1080p, often 10-bit, with a keyframe every 6 frames; decoding it to a random frame
// takes ~100–150 ms, where this one takes ~15 ms (~/sandbox/studio-next/spikes/preview/REPORT.md). It changes
// nothing a render reads: the preview decodes it in place of the file the composition names and scales the
// composition's crops to it (renderer/src/bin/studio-preview/app.rs), so its picture is softer, not different.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, renameSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { span } from "../lib/trace";
import { sharedOutDir } from "../paths";

/** Half of 1080: what a preview window of up to ~1000 points across shows on a 2x screen. */
const SHORT_EDGE = 540;
const SUFFIX = `.preview${SHORT_EDGE}.mp4`;

const inside = (dir: string, p: string): boolean => {
  const r = path.relative(dir, p);
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
};

/** The probe the decision needs: the stream's height and whether it is already small. */
function height(file: string): number {
  try {
    const out = execFileSync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", file],
      { encoding: "utf-8" },
    );
    return parseInt(out.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

/**
 * For each recording among `srcs` (paths under `publicDir`), its preview proxy: {src: absolute path}. Deck videos
 * (in the script's out dir, re-rendered on each deck edit) and anything with alpha (.webm) are left alone: they are
 * cheap to seek already. `build`: make the ones missing (else only report those already made).
 */
export function previewProxies(
  srcs: string[],
  projectDir: string,
  outDir: string,
  publicDir: string,
  opts: { build: boolean },
): Record<string, string> {
  const proxyDir = sharedOutDir(projectDir, outDir, "proxies");
  const map: Record<string, string> = {};
  const now = new Date();
  for (const src of srcs) {
    const file = path.resolve(publicDir, src);
    if (!existsSync(file) || path.extname(file).toLowerCase() === ".webm") continue;
    // the public dir links into the project and its cache: decide by where the file really is
    const real = realpathSync(file);
    if (inside(realpathSync(outDir), real) && !inside(realpathSync(proxyDir), real)) continue;
    const { mtimeMs, size } = statSync(file);
    const key = createHash("sha1").update(`${file}\0${mtimeMs}\0${size}`).digest("hex").slice(0, 16);
    const out = path.join(proxyDir, `${key}${SUFFIX}`);
    if (existsSync(out)) {
      utimesSync(out, now, now); // in use: the cache keeps what has been touched lately (commands/cache.ts)
      map[src] = out;
      continue;
    }
    if (!opts.build || height(file) <= SHORT_EDGE) continue;
    console.log(`Preview proxy: ${src} → ${path.basename(out)} (${SHORT_EDGE}p, 8-bit, a keyframe every 6 frames)`);
    span("preview proxy", () =>
      execFileSync(
        "ffmpeg",
        [
          ...["-y", "-v", "error", "-stats", "-i", file, "-map", "0:v:0", "-an"],
          // 8-bit 4:2:0 in the source's own range and matrix: the preview reads the tags as the export does
          ...["-vf", `scale=-2:${SHORT_EDGE}:flags=bilinear,format=yuv420p`],
          // every frame keeps its time (a camera's variable rate), as the 1080p proxy does
          ...["-fps_mode", "passthrough", "-enc_time_base", "1:90000"],
          ...["-g", "6", "-bf", "0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"],
          ...["-f", "mp4", `${out}.partial`],
        ],
        { stdio: "inherit" },
      ),
    );
    renameSync(`${out}.partial`, out);
    map[src] = out;
  }
  return map;
}
