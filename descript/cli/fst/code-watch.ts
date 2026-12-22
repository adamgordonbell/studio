/**
 * code-watch.ts — tells when the editor's source files change on disk.
 *
 * In: descript/ and whom to tell. Out: a call per burst of saves, with the last file saved. Owns the file
 * watchers. Must not know what the change leads to.
 */
import fs from "node:fs";
import path from "node:path";

/** Editors write a file in several steps, and people save several at once. */
const BURST_MS = 400;

function watch(dir: string, counts: (file: string) => boolean, changed: (file: string) => void): void {
  let timer: NodeJS.Timeout | undefined;
  try {
    fs.watch(dir, { recursive: true }, (_event, f) => {
      const file = String(f ?? "");
      if (!file.endsWith(".ts") || !counts(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => changed(file), BURST_MS);
    });
  } catch {
    // no recursive watch here: the page is reloaded and the server restarted by hand
  }
}

export function watchCode(
  root: string,
  on: {
    /** client/: bundled on every request, so the pages need only reload */
    client: (file: string) => void;
    /** cli/ or lib/: this process runs the old code until it restarts */
    server: (file: string) => void;
  },
): void {
  watch(path.join(root, "client"), (f) => !f.startsWith("dist"), on.client);
  for (const dir of ["cli", "lib"]) watch(path.join(root, dir), (f) => !f.startsWith("."), (f) => on.server(`${dir}/${f}`));
}
