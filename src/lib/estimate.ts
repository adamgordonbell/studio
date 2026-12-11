// How long a step over a whole recording will take, said before it starts (a first compile otherwise sits silent
// for minutes). Rates measured 2026-11-26 on a 10.3 min 4K h264 take on the laptop: face detection 31 s, the
// 1080p proxy 52 s. Both scale with the pixels decoded.
import { execFileSync } from "node:child_process";

const SECONDS_PER_4K_MINUTE = { faces: 3, proxy: 5 } as const;

/** "about 50 s for 10.3 min of 3840×2160", or "" when the file cannot be probed. */
export function estimate(file: string, step: keyof typeof SECONDS_PER_4K_MINUTE): string {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height:format=duration",
        "-of",
        "json",
        file,
      ],
      { encoding: "utf-8" },
    );
    const j = JSON.parse(out) as { streams?: { width: number; height: number }[]; format?: { duration?: string } };
    const s = j.streams?.[0];
    const min = Number(j.format?.duration) / 60;
    if (!s || !Number.isFinite(min)) return "";
    const secs = min * SECONDS_PER_4K_MINUTE[step] * ((s.width * s.height) / (3840 * 2160));
    const said = secs < 90 ? `${Math.max(5, Math.round(secs / 5) * 5)} s` : `${Math.round(secs / 60)} min`;
    return `about ${said} for ${min.toFixed(1)} min of ${s.width}×${s.height}`;
  } catch {
    return "";
  }
}
