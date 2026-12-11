import { dirname, join } from "node:path";
import { loadEnv, projectRootFor } from "../../src/env.js";

// Keys (src/env.ts): the environment, then ~/.config/studio/.env, then the .env of the project the clip script is in.
loadEnv({ projectRoot: projectRootFor([process.env.CAPTURE_SCRIPT ?? ""], process.cwd()) });

/** Where clips are written: CAPTURE_OUT, else out/ beside the script being run (the runner sets CAPTURE_SCRIPT). */
export const OUT_DIR =
  process.env.CAPTURE_OUT ??
  (process.env.CAPTURE_SCRIPT ? join(dirname(process.env.CAPTURE_SCRIPT), "out") : join(process.cwd(), "out"));

/** Tiny argv parser: --key value / --flag. */
export function args(argv = process.argv.slice(2)): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[k] = v;
  }
  return out;
}

export function need(a: Record<string, string>, key: string, hint: string): string {
  if (!a[key]) {
    console.error(`missing --${key} (${hint})`);
    process.exit(2);
  }
  return a[key];
}
