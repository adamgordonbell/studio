// Where a render's files go while it runs, and how they land. A render writes its video to a partial
// path and renames it into place once it is complete and fixed up, so a killed or failing render
// never leaves a half-written output.mp4 (or a stale one that looks new), and its record of what it
// was built from (built.json, read by `render --changed`) is written the same way, after the video.

import { renameSync, writeFileSync } from "node:fs";
import type { Built } from "../changed";

/** The path a render writes to before its output is complete: out/output.mp4 → out/output.partial.mp4 */
export const partialPath = (output: string): string => output.replace(/\.mp4$/, ".partial.mp4");

/** What an output was rendered from, for `render --changed` (see src/changed.ts) */
export const builtPath = (output: string): string => output.replace(/\.mp4$/, ".built.json");

/** Write a file through a temporary name and a rename, so readers see the old or the new one, never a partial. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

/**
 * Land a finished render: the video moves into place, then its record of what it was built from.
 * In that order, so a stop between the two leaves a record that is at worst stale (and makes
 * `--changed` redo too much), never one that vouches for an output it doesn't describe.
 */
export function finishOutput(partial: string, output: string, built?: Built): void {
  renameSync(partial, output);
  if (built) writeFileAtomic(builtPath(output), JSON.stringify(built));
}
