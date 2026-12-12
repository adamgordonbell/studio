// What evaluate() needs to know about each source file, read once with ffprobe (Node only: not for the bundle).

import { execFileSync } from "node:child_process";
import path from "node:path";
import type { SourceInfo, Sources } from "./types";

function ratio(s: string | undefined): number {
  if (!s) return 0;
  const [a, b] = s.split("/").map(Number);
  return b ? a / b : a;
}

/** Width, height, frame rate, frame count and alpha of a video file's first video stream. */
export function probeSource(file: string): SourceInfo {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,duration,pix_fmt:stream_tags=alpha_mode,ALPHA_MODE:format=duration",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf-8" },
  );
  const j = JSON.parse(out) as {
    streams: {
      width: number;
      height: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      nb_frames?: string;
      duration?: string;
      pix_fmt?: string;
      tags?: Record<string, string>;
    }[];
    format?: { duration?: string };
  };
  const s = j.streams[0];
  if (!s) throw new Error(`no video stream in ${file}`);
  const fps = ratio(s.avg_frame_rate) || ratio(s.r_frame_rate);
  const duration = Number(s.duration ?? j.format?.duration ?? 0);
  const frames = s.nb_frames ? Number(s.nb_frames) : duration ? Math.round(duration * fps) : undefined;
  const tags = Object.fromEntries(Object.entries(s.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const alpha = tags.alpha_mode === "1" || /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(s.pix_fmt ?? "");
  if (/\.(png|jpe?g|webp)$/i.test(file))
    return { width: s.width, height: s.height, fps: 0, frames: 1, still: true, ...(alpha ? { alpha: true } : {}) };
  return { width: s.width, height: s.height, fps, ...(frames ? { frames } : {}), ...(alpha ? { alpha: true } : {}) };
}

/** Probe every named source, resolved against the project (public) dir. */
export function probeSources(srcs: string[], publicDir: string): Sources {
  const out: Sources = {};
  for (const src of srcs) out[src] = probeSource(path.resolve(publicDir, src));
  return out;
}
