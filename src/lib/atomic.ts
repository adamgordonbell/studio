// Files written whole: to a temporary name beside the file, then renamed over it, so a reader sees the old file or
// the new one and never half of one. The temporary name carries the process id, because a command and the background
// analysis worker can write the same file at once.
import { linkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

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

const jsonLine = (v: unknown) => JSON.stringify(v) + "\n";

/** Write a JSON file whole: one line, with its newline. */
export const writeJsonAtomic = (file: string, v: unknown): void => {
  writeFileAtomic(file, jsonLine(v));
};

/** Write a JSON file whole only if there is none: one another process writes meanwhile is kept. */
export function createJsonAtomic(file: string, v: unknown): void {
  const tmp = tempName(file);
  try {
    writeFileSync(tmp, jsonLine(v));
    linkSync(tmp, file); // unlike a rename, refuses when the file exists
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * A file another program writes (ffmpeg, a Vision helper, a script), whole: `make` has it write to the path it is
 * given, which then takes `file`'s place. The path is this process's own and ends in `file`'s extension, which such
 * programs choose the format by. When `make` throws, or wrote nothing, `file` is as it was and no temporary is left.
 */
export function makeFileAtomic<T>(file: string, make: (tmp: string) => T): T {
  const tmp = `${tempName(file)}${path.extname(file)}`;
  try {
    const made = make(tmp);
    renameSync(tmp, file);
    return made;
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
