// Studio's Python: the venv `just setup-python` makes at .venv (requirements.txt), which runs src/tools/helpers/*.py and prep/*.py (face
// detection, masks, lip sync, frame use, the deck checks). A pinned version (~/.studio-cache/versions/<sha>) or any
// other git worktree of Studio has no .venv of its own; it uses the main checkout's.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The main checkout a git worktree belongs to (its `.git` is a file: `gitdir: <main>/.git/worktrees/<name>`). */
export function mainCheckoutOf(root: string): string | undefined {
  const dotGit = path.join(root, ".git");
  if (!statSync(dotGit, { throwIfNoEntry: false })?.isFile()) return undefined;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf-8"));
  const gitdir = m && path.resolve(root, m[1]);
  const main = gitdir && /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitdir);
  return main ? main[1] : undefined;
}

export class PythonMissingError extends Error {
  constructor(root: string, main: string | undefined) {
    super(
      `Studio's Python venv is missing: no ${path.join(root, ".venv/bin/python")}` +
        (main ? ` and none in the main checkout, ${main}` : "") +
        `.\n  Make it with \`just setup-python\` in ${main ?? root}` +
        (main ? " (its other checkouts, pinned versions included, use that one)" : ""),
    );
    this.name = "PythonMissingError";
  }
}

let noted = false;

/** The venv's python: this checkout's, else its main checkout's (said once). Throws PythonMissingError. */
export function venvPython(root = STUDIO_ROOT): string {
  const own = path.join(root, ".venv", "bin", "python");
  if (existsSync(own)) return own;
  const main = mainCheckoutOf(root);
  const theirs = main && path.join(main, ".venv", "bin", "python");
  if (theirs && existsSync(theirs)) {
    if (!noted) console.warn(`→ Python: ${root} has no .venv; using ${path.join(main, ".venv")}`);
    noted = true;
    return theirs;
  }
  throw new PythonMissingError(root, main);
}

/** venvPython for a command: a missing venv prints why and exits 1 instead of throwing. */
export function venvPythonOrExit(root = STUDIO_ROOT): string {
  try {
    return venvPython(root);
  } catch (err) {
    if (!(err instanceof PythonMissingError)) throw err;
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
