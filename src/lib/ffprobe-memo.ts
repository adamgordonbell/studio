// ffprobe answers kept for the life of the process, by file version (path, mtime, size). A compile probes every
// clip and recording it places (~17 on a short, 3 s under load); a long-running process that compiles again and
// again (the native preview, on each save) asks the same questions of the same files, and gets them from here.

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";

const memo = new Map<string, string>();

/** `ffprobe <args> <file>`'s stdout. Throws as execFileSync does when ffprobe fails (a failure is not kept). */
export function ffprobe(args: string[], file: string, opts: { quiet?: boolean } = {}): string {
  let version = "";
  try {
    const s = statSync(file);
    version = `${s.mtimeMs}:${s.size}`;
  } catch {
    // a missing file: ffprobe says so below
  }
  const key = JSON.stringify([args, file, version]);
  const hit = version ? memo.get(key) : undefined;
  if (hit !== undefined) return hit;
  const out = execFileSync("ffprobe", [...args, file], {
    encoding: "utf-8",
    maxBuffer: 1 << 26,
    ...(opts.quiet ? { stdio: ["ignore", "pipe", "ignore"] as const } : {}),
  });
  if (version) memo.set(key, out);
  return out;
}
