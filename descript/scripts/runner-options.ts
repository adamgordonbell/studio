/**
 * runner-options.ts — what the test runner's config adds to one test file's result, for a kept pass
 * (scripts/test-inputs.ts): the options in force for the file, and the files the config loads for it.
 *
 * The config is evaluated, not read as text, so a comment, a file put in or out of a tier, or another
 * worker count leaves every pass good. An option counts unless it is named here as one that cannot
 * change a result.
 */
import fs from "node:fs";
import path from "node:path";

export interface Runner {
  /** The runner's own packages. */
  packages: string[];
  /** The part's name, as said to a reader; the options as text; the setup files. */
  of(test: string): { name: string; options: string; files: string[] };
}

/** Which files run and in what order, how many at once, what is printed. A file that owed its pass to
 *  its neighbours would have failed the leak checks (test/setup/globals-as-found.ts). */
const NOT_RESULT = new Set(["include", "exclude", "projects", "name", "maxWorkers", "minWorkers", "reporters", "poolOptions", "setupFiles", "extends"]);
const POOL_NOT_RESULT = new Set(["maxThreads", "minThreads", "maxForks", "minForks"]);
/** Playwright's: each test has a page and a reset server of its own. */
const SPEC_NOT_RESULT = new Set(["testMatch", "testDir", "workers", "reporter", "outputDir"]);
/** The plugin that writes durations down (scripts/test-times-record.ts). */
const NOT_RESULT_PLUGINS = new Set(["record-test-times"]);
/** What the config imports for that plugin, for which files run, and for the choice of a file's pool: the pool chosen counts. */
const NOT_RESULT_CODE = new Set(["scripts/test-times-record.ts", "scripts/test-tiers.ts", "test/setup/patches-globals.ts"]);

type Options = Record<string, unknown>;
const without = (o: Options, drop: Set<string>): Options => Object.fromEntries(Object.entries(o).filter(([k]) => !drop.has(k)));

/** Options as text: keys in order, functions and patterns by their source, no path of this checkout. */
const text = (o: unknown, root: string): string => JSON.stringify(o, (_k, v: unknown) => {
  if (typeof v === "function" || v instanceof RegExp) return String(v);
  if (typeof v === "string") return v.replaceAll(root, ".");
  return v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;
}) ?? "";

/** `**` and `*` of a glob; node's own matcher still prints a warning. */
const globOf = (g: string): RegExp => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*/g, (m) => (m === "*" ? "[^/]*" : "(?:.*/)?"))}$`);

interface VitestTest extends Options { include?: string[]; exclude?: string[]; pool?: string; poolOptions?: Record<string, Options>; setupFiles?: string[]; projects?: { test?: VitestTest }[] }
export interface VitestConfig { plugins?: unknown[]; test?: VitestTest }

/** `code`: the files of ours the config imports, which its plugins are written in. */
export function vitestRunner(root: string, config: VitestConfig, code: string[] = []): Runner {
  const { plugins = [], test = {}, ...rest } = config;
  const kept = (plugins.flat() as ({ name?: string } | false)[]).filter((p) => !!p).filter((p) => !NOT_RESULT_PLUGINS.has(p.name ?? ""));
  const matches = (f: string, globs: string[] = []) => globs.some((g) => g === f || globOf(g).test(f));
  return {
    packages: ["vitest"],
    of(file) {
      const own = (test.projects ?? []).map((p) => p.test ?? {}).find((p) => matches(file, p.include) && !matches(file, p.exclude)) ?? {};
      const pool = own.pool ?? test.pool ?? "forks";
      const poolOptions = without({ ...test.poolOptions?.[pool], ...own.poolOptions?.[pool] }, POOL_NOT_RESULT);
      const setups = [...(test.setupFiles ?? []), ...(own.setupFiles ?? [])];
      return {
        name: `vitest.config.ts${own.name ? ` (its options for ${JSON.stringify(own.name)} files)` : ""}`,
        options: text([rest, without(test, NOT_RESULT), without(own, NOT_RESULT), pool, poolOptions, setups, kept.map((p) => ({ ...p }))], root),
        files: [...new Set([...setups, ...(kept.length ? code.filter((f) => !NOT_RESULT_CODE.has(f)) : [])])],
      };
    },
  };
}

export function playwrightRunner(root: string, config: Options): Runner {
  const options = text(without(config, SPEC_NOT_RESULT), root);
  return { packages: ["@playwright/test", "tsx"], of: () => ({ name: "playwright.config.ts", options, files: [] }) };
}

/** The runner of a tier, from its config as this process's environment makes it. */
export async function runnerOf(root: string, browser: boolean): Promise<Runner> {
  const file = path.join(root, browser ? "playwright.config.ts" : "vitest.config.ts");
  const config = await import(file) as { default: Options & { default?: Options } };
  const options = config.default.default ?? config.default;
  if (browser) return playwrightRunner(root, options);
  const code = [...fs.readFileSync(file, "utf8").matchAll(/from "\.\/([^"]+?)(\.[jt]s)?"/g)].map((m) => `${m[1]}.ts`);
  return vitestRunner(root, options, code);
}
