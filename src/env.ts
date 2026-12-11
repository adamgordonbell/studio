// The key loader: where API keys and other settings come from (.env.example lists them).
//
//   1. the process environment: a variable already set (and not empty) always wins
//   2. $STUDIO_ENV_FILE if set, else ~/.config/studio/.env: the keys of this machine
//   3. <project>/.env, beside studio.yaml, when the project is known: a key only this project uses
//
// Each file is plain KEY=VALUE lines: `#` starts a comment line, `export ` in front is allowed, a value may be in
// single or double quotes, and an empty value counts as not set. Nothing is expanded ($VAR stays as written).
// descript/ reads the same files in the same order, so a key is set once for both.
//
// This module imports nothing from Studio, so anything can load keys first (capture/, scripts).
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** KEY=VALUE lines → pairs, in file order. Lines that are not assignments are skipped. */
export function parseEnv(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "").trim(); // an unquoted value ends at a ` #` comment
    out.push([m[1], value]);
  }
  return out;
}

/** The machine's key file: $STUDIO_ENV_FILE, else ~/.config/studio/.env. */
export function userEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STUDIO_ENV_FILE) return env.STUDIO_ENV_FILE; // "" is not set
  return path.join(os.homedir(), ".config", "studio", ".env");
}

/** The files read, first to last: an earlier one's key is kept over a later one's. */
export function envFiles(projectRoot?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [userEnvFile(env), ...(projectRoot ? [path.join(projectRoot, ".env")] : [])];
}

/**
 * Fill `env` (process.env) with the keys it does not already have, from the machine's file and then the
 * project's. Safe to call again, e.g. once the project is known. Returns the keys it set and where from.
 */
export function loadEnv(opts: { projectRoot?: string; env?: NodeJS.ProcessEnv } = {}): { key: string; file: string }[] {
  const env = opts.env ?? process.env;
  const set: { key: string; file: string }[] = [];
  for (const file of envFiles(opts.projectRoot, env)) {
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue; // unreadable: the same as not there
    }
    for (const [key, value] of parseEnv(text)) {
      if (env[key] || !value) continue;
      env[key] = value;
      set.push({ key, file });
    }
  }
  return set;
}

/**
 * The project a command line is about: the first argument that is (or is inside) a folder with a studio.yaml,
 * else the first such folder at or above `cwd`. Only used to find the project's .env.
 */
export function projectRootFor(args: string[], cwd: string): string | undefined {
  const up = (start: string): string | undefined => {
    let dir = start;
    for (;;) {
      if (existsSync(path.join(dir, "studio.yaml"))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  };
  for (const a of args) {
    if (!a || a.startsWith("-")) continue;
    const p = path.resolve(cwd, a);
    try {
      const found = up(statSync(p).isDirectory() ? p : path.dirname(p));
      if (found) return found;
    } catch {
      // not a path
    }
  }
  return up(path.resolve(cwd));
}

/** What a CLI entry point calls first: keys for the project its arguments name. */
export function loadEnvForCli(args: string[] = process.argv.slice(2)): void {
  loadEnv({ projectRoot: projectRootFor(args, process.env.STUDIO_CWD ?? process.cwd()) });
}
