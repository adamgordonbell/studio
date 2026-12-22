// Files written whole: to a temporary name beside the file, then renamed over it, so a reader sees the old file or
// the new one and never half of one. The temporary name carries the process id, because a command and the background
// analysis worker can write the same file at once.
import { renameSync, rmSync, writeFileSync } from "node:fs";

/** The name this process writes `file` under before it is whole. */
export const tempName = (file: string): string => `${file}.${process.pid}.tmp`;

/** Write a file whole. A write that fails leaves the file as it was, and no temporary. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = tempName(file);
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Write a JSON file whole: one line, with its newline. */
export const writeJsonAtomic = (file: string, v: unknown): void => {
  writeFileAtomic(file, JSON.stringify(v) + "\n");
};
