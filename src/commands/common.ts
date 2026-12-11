// Shared by the `motion` commands (src/commands/*): the repo root, example resolution, and the
// error a command throws to have the dispatcher (src/cli.ts) print usage.

import { existsSync } from "node:fs";
import path from "node:path";
import { findProjectRoot, projectDirOf } from "../project";

export const ROOT = process.cwd();

/**
 * A path the person typed, read from where they typed it. bin/studio runs every command from the Studio checkout
 * and says where it was called from in STUDIO_CWD; `just motion` runs from the checkout, so ROOT is right there.
 */
export const callerPath = (p: string): string => path.resolve(process.env.STUDIO_CWD ?? ROOT, p);

/** Thrown by a command whose arguments don't make sense; the dispatcher prints usage and exits 0. */
export class UsageError extends Error {
  constructor() {
    super("usage");
    this.name = "UsageError";
  }
}

/** Resolve an example arg → absolute project dir, or exit. */
export function resolveExample(arg: string): string {
  // a new-layout project (src/project.ts): its root, any folder inside it, or one of its scripts (<name>.md)
  // examples/ first, then fixtures/ (feature tests in the same layout)
  const inExamples = path.resolve(ROOT, "examples", arg);
  const given = existsSync(inExamples) ? inExamples : path.resolve(ROOT, "fixtures", arg);
  if (given.endsWith(".md") && existsSync(given)) return projectDirOf(given);
  const root = existsSync(given) ? findProjectRoot(given) : null;
  if (root) return root;
  const dir = given;
  if (!existsSync(dir)) {
    console.error(`✗ Example not found: ${inExamples} (nor in fixtures/)`);
    process.exit(1);
  }
  return dir;
}
