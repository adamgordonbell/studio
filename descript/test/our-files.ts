/**
 * our-files.ts — the one way for a test to reach our own source by path: to read it as text, load a
 * command's file, or start a command. No import names those files, so the globs at the call are what
 * a kept pass depends on (scripts/test-inputs.ts reads them there: write them out as strings). A test
 * that reaches source any other way always runs.
 *
 * A glob is one file, `dir/*` (the .ts files in a folder) or `dir/**` (and in its folders).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..");

/** The files the globs name, relative to `root`, sorted. A glob that names nothing is an error. */
export function expand(root: string, globs: readonly string[]): string[] {
  return [...new Set(globs.flatMap((g) => {
    const [, dir, all] = /^(.*)\/(\*\*?)$/.exec(g) ?? [];
    const found = !dir ? [g].filter((f) => fs.existsSync(path.join(root, f)))
      : fs.readdirSync(path.join(root, dir), { recursive: all === "**", encoding: "utf8" })
        .filter((f) => /\.ts$/.test(f) && !/(^|\/)(dist|node_modules)\//.test(f)).map((f) => `${dir}/${f}`);
    if (!found.length) throw new Error(`no file of ours is ${g}`);
    return found;
  }))].sort();
}

/** Path from descript/ → the text of each file named. */
export const ourText = (...globs: string[]): Record<string, string> =>
  Object.fromEntries(expand(ROOT, globs).map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")]));

let runs = 0;
/** Command files, by name without folder or `.ts`. What they import counts as the test's input too. */
export function ourCommands(...globs: string[]) {
  const at = new Map(expand(ROOT, globs).map((f) => [path.basename(f, ".ts"), path.join(ROOT, f)]));
  const file = (name: string): string => {
    const f = at.get(name);
    if (!f) throw new Error(`${name} is not among the files this test names (${globs.join(", ")})`);
    return f;
  };
  return {
    names: [...at.keys()],
    /** Its absolute path: what process.argv[1] is when it is run. */
    path: file,
    /** Its text. */
    text: (name: string): string => fs.readFileSync(file(name), "utf8"),
    /** Load a fresh copy of its own file, which runs it when process.argv[1] is its path. What it imports
     *  stays loaded, and so does the file itself with `fresh` false. */
    load: (name: string, fresh = true): Promise<unknown> => import(/* @vite-ignore */ `${file(name)}${fresh ? `?run=${++runs}` : ""}`),
    /** Run it as a program: slow, so only for what a program alone can show. */
    start: (name: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((done) => execFile(path.join(ROOT, "node_modules/.bin/tsx"), [file(name), ...args], { env, cwd: ROOT }, (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, stdout, stderr }))),
  };
}
