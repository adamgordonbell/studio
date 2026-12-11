// How loud a render is, said at the end of every `motion render`.
//
// Studio plays a recording's sound as it is: nothing in compile, plan or render changes its level. A take that
// was recorded quiet and never went through `studio audio` therefore renders quiet, and nothing said so (one
// walk-and-talk video shipped at -35 LUFS). This measures the finished file and warns when it is
// far from where `studio audio` puts a take.
import { spawnSync } from "node:child_process";

/** Where `studio audio` levels a take (commands/audio.ts, AUPHONIC_GENTLE). */
export const TARGET_LUFS = -16;
/** Further than this from the target is worth a warning: a take as recorded, or one mastered for something else. */
export const TOLERANCE_LU = 4;

/** ffmpeg's ebur128 summary → integrated loudness in LUFS. Null when there is none (no sound, or silence). */
export function parseIntegrated(stderr: string): number | null {
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const found = /I:\s+(-?\d+(?:\.\d+)?) LUFS/.exec(summary);
  if (!found) return null;
  const lufs = parseFloat(found[1]);
  // ebur128 reports -70 for a track that never gets above its gate: silence, not a level
  return lufs <= -70 ? null : lufs;
}

/** Integrated loudness of a file's sound. Null when it has none or ffmpeg could not read it. */
export function measureLoudness(file: string): number | null {
  const run = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128", "-f", "null", "-"],
    {
      encoding: "utf-8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (run.status !== 0) return null;
  return parseIntegrated(run.stderr);
}

/** The line a render prints about its sound, and whether it is a warning. */
export function loudnessLine(lufs: number | null): { text: string; warn: boolean } {
  if (lufs === null) return { text: "sound     none measured", warn: false };
  const level = `${lufs.toFixed(1)} LUFS`;
  const off = lufs - TARGET_LUFS;
  if (off < -TOLERANCE_LU)
    return {
      text: `⚠ sound     ${level}: ${Math.round(-off)} dB quieter than ${TARGET_LUFS}. \`studio audio\` enhances and levels the take`,
      warn: true,
    };
  if (off > TOLERANCE_LU)
    return { text: `⚠ sound     ${level}: ${Math.round(off)} dB louder than ${TARGET_LUFS}`, warn: true };
  return { text: `sound     ${level}`, warn: false };
}
