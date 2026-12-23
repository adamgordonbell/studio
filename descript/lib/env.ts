/**
 * env.ts — where API keys come from. One rule, shared with Studio (src/env.ts) and cli.sh:
 *
 *   1. the process environment wins (a variable already set, and not empty, is never overwritten);
 *   2. then the user file: $STUDIO_ENV_FILE if set, else ~/.config/studio/.env;
 *   3. then the project's `.env`: beside the nearest studio.yaml at or above the directory the
 *      command was called from ($STUDIO_CWD — the wrappers export it before they cd here — else
 *      the working directory), or in that directory itself when no studio.yaml is found.
 *
 * The files are plain KEY=VALUE, one per line (the repo's .env.example lists the keys):
 * blank lines and `#` comment lines are skipped, a leading `export ` is allowed, a value may be
 * wrapped in matching single or double quotes, an unquoted value ends at ` #`, and an empty value
 * counts as not set. No variable expansion, no escapes, no multi-line values. cli.sh parses the
 * same format in bash; keep the two, and src/env.ts, in step.
 *
 * Foundation-level (no imports from the concern areas) so text, build and transport can all
 * call `loadStudioEnv()` right before they read a key.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Parse KEY=VALUE text as cli.sh does (test/cli-sh.test.ts holds the two together). The first value given
 *  to a key stands; an empty one is none. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2];
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) {
      value = value.slice(1, -1);
    } else {
      value = ` ${value}`.replace(/\s#.*$/, "").trim();
    }
    if (value && !(key in out)) out[key] = value;
  }
  return out;
}

/** The files read, in priority order (first one to define a key wins). Missing files are skipped. */
export function envFiles(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const userFile = env.STUDIO_ENV_FILE || path.join(os.homedir(), ".config", "studio", ".env");
  const start = path.resolve(env.STUDIO_CWD || cwd);
  let projectDir = start;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "studio.yaml"))) {
      projectDir = dir;
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  return [userFile, path.join(projectDir, ".env")];
}

let loaded = false;

/**
 * Fill `process.env` from the env files, never overwriting a variable that is already set.
 * Idempotent and cheap: the files are read once per process. Call it before reading a key.
 */
export function loadStudioEnv(): void {
  if (loaded) return;
  loaded = true;
  applyEnvFiles(process.env, envFiles());
}

/** The loader's core, over an explicit environment and file list (what the tests drive). */
export function applyEnvFiles(env: NodeJS.ProcessEnv, files: string[]): void {
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf-8");
    } catch {
      continue; // absent or unreadable: the next source, or the caller's "not set" error, speaks
    }
    for (const [k, v] of Object.entries(parseEnvFile(text))) {
      if (!env[k] && v) env[k] = v;
    }
  }
}
