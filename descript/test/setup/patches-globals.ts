/**
 * patches-globals.ts — which test files need a worker and a module registry of their own.
 *
 * The default tier runs in two vitest projects (vitest.config.ts). Most files share: a worker keeps
 * its loaded modules from one file to the next, which saves starting a process and loading `lib/`
 * again for each. A file that replaces a module (`vi.mock` only takes effect on a module not loaded
 * yet) or a global (the environment, `process.argv`, `crypto.randomUUID`, `fetch`) would leave that
 * for the files after it, so it runs alone.
 *
 * Nobody keeps a list: a file is read, with the helpers under test/ that it imports, and one that
 * does any of the below runs alone. `test/setup/globals-as-found.ts` fails a shared file that
 * changes a global in a way this does not see. `vi.spyOn` is not here: vitest restores spies after
 * each file.
 */
import fs from "node:fs";
import path from "node:path";

const SET = String.raw`\s*(\?\?|\|\|)?=(?![=>])`;
const PATCHES = new RegExp(
  [
    String.raw`\bvi\s*\.\s*(mock|doMock|unmock|doUnmock|resetModules|stubGlobal|stubEnv|useFakeTimers|setSystemTime)\b`,
    String.raw`\bprocess\.env(\.\w+|\[[^\]]+\])${SET}`,
    String.raw`\bdelete process\.env\b`,
    String.raw`\bObject\.assign\(\s*(process\.env|globalThis)\b`,
    String.raw`\bprocess\.(argv|exitCode|exit|env)${SET}`,
    String.raw`\bprocess\.chdir\(`,
    String.raw`\b(globalThis|console|Math|Date)\.\w+${SET}`,
    String.raw`\bObject\.defineProperty\(\s*globalThis\b`,
  ].join("|"),
);

/** A file's text without its comments. A string is stepped over whole: a glob in one ("cli/*") opens no comment. */
const code = (file: string): string =>
  fs.readFileSync(file, "utf8").replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, (found, quote) => (quote ? found : ""));

/** The files under test/ that this one imports. */
function helpers(file: string, text: string): string[] {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)]
    .map((m) => path.resolve(path.dirname(file), m[1].replace(/\.js$/, "")).replace(/(\.ts)?$/, ".ts"))
    .filter((f) => f.includes(`${path.sep}test${path.sep}`) && fs.existsSync(f));
}

/** Does the test file at `file`, or a helper it imports, replace a module or a global? */
export function patchesGlobals(file: string, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = code(file);
  return PATCHES.test(text) || helpers(file, text).some((f) => patchesGlobals(f, seen));
}

/** Every *.test.ts under `dir`. */
export const testFilesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".test.ts")).map((f) => path.join(dir, f)).sort();
