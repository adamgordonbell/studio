/**
 * test-inputs.ts — what a test file's result depends on, part by part, and one hash of all of it
 * (scripts/test-cached.ts).
 *
 * The parts cover file contents, never dates:
 *   - the test file, the runner's setup files, and everything they import, all the way down (the real
 *     module behind a `vi.mock` included), as TypeScript resolves it. Not what only `import type`
 *     names: the runner erases it unread;
 *   - the data it can read, a fixture folder at a time: test/fixtures/<name> counts when the test, or
 *     a helper of its, says <name> anywhere (`"116/116.debackup"`, `["112", "116"]`); all of them when
 *     it lists a folder of fixtures; data beside a test file, for every test in that folder; and
 *     python/, reference/, cli.sh and the like when it or our code it imports says their name;
 *   - the runner's options for this file (scripts/runner-options.ts), not the config's text;
 *   - each npm package it imports or names, and the runner's own, with all they depend on, by the
 *     version in package-lock.json; what tsconfig.json and package.json say that a run can feel;
 *     the tier, node's version;
 *   - the environment variables the code names, those that are set (a key or token: only that it
 *     is), in the environment or a .env file it reads; and which ffmpeg, ffprobe and uv it finds,
 *     when it says their name.
 *
 * A test that reads source as text, starts a program of ours, or imports by a computed path depends
 * on files no import names. Through test/our-files.ts it names them at the call, and they count: the
 * text of an `ourText` file, and an `ourCommands` file with all it imports. Any other way it has no
 * hash (`null`): it always runs.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { envFiles, parseEnvFile } from "../lib/env";
import { expand } from "../test/our-files";
import type { Runner } from "./runner-options";

/** Data outside test/ that code or tests read: a test's when it, or what it imports, says the name. */
const DATA = ["python", "reference", "edit-defaults.yaml", "labels-contract.json", "sound-reference.json", "cli.sh", "package.json", "../episode-format"];
/** What a run cannot feel, of tsconfig.json (which files the type check covers, and how strict it is)
 *  and package.json (the packages count by the version installed, one by one). */
const NOT_RUN: Record<string, string[]> = {
  "tsconfig.json": ["include", "exclude", "files"],
  "package.json": ["name", "version", "private", "description", "main", "keywords", "author", "scripts", "dependencies", "devDependencies"],
};
const NOT_COMPILED = ["noEmit", "outDir", "skipLibCheck", "forceConsistentCasingInFileNames", "incremental", "tsBuildInfoFile"];
/** What a checkout keeps about the project in the ui-edit fixture, if the editor was ever opened on
 *  it there: labels and drafts by project id, which a test on that fixture then reads too. */
const UI_EDIT_STATE = [".labels", ".draft-manifests"].flatMap((d) => ["", ".json"].map((e) => `${d}/a0245330-83cf-49ab-9b35-47662c6cb0a2${e}`));
/** Where the editor starts (scripts/build-client.ts builds the pages from client/). */
const EDITOR = ["cli/fst-serve.ts", "client/main.ts", "client/chain/main.ts"];
const TOOLS = ["ffmpeg", "ffprobe", "uv"];
/** Not in the repository: installed, or written by a run (the browser tests' server makes `generated-*`). */
const NOT_DATA = /(^|\/)(node_modules|\.venv|__pycache__|\.DS_Store|\.pytest_cache|\.ruff_cache|\.cache|\.audio-cache|\.test-times|test-results|playwright-report)(\/|$)|(^|\/)(generated-|\.embedding-cache\.db)[^/]*$/;
const CODE = /\.[cm]?tsx?$/;

/** Every word of a text that could name a fixture, a file or a variable, `.` and `-` inside it included. */
const wordsOf = (code: string): Set<string> => new Set(code.match(/[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*/g)?.flatMap((w) => [w, ...w.split(/[.-]/)]));

const sha = (s: string | Buffer): string => createHash("sha1").update(s).digest("hex");
/** Comments out; a glob in a string (`"lib/**"`) is not the start of one. */
const strip = (text: string): string => text.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, (_, string?: string) => string ?? "");

/** A call to test/our-files.ts with its globs written out. */
const DECLARED = /\b(ourText|ourCommands)\(\s*((?:["'][^"'\n]+["']\s*,?\s*)+)\)/g;
const HELPER = "test/our-files.ts";

/** Why this text reaches source by path other than through test/our-files.ts: a string naming a source
 *  folder or a .ts file, the repository's root worked out from where the file is, a computed import, a
 *  program started (but ffmpeg's and uv's), the page's bundle built. Null when it does not. `counted`:
 *  whether a named .ts file is among the test's inputs already, or is none of ours.
 *  Better to run one too many than to keep a stale pass. */
export function readsSource(text: string, counted: (name: string) => boolean = () => false): string | null {
  const code = strip(text)
    .replace(DECLARED, "")
    .replace(/\b(from|import)\s*["'][^"']+["']/g, "")
    .replace(/\b(import|vi\.\w+|importActual|require)\s*(<[^(]*>)?\(\s*["'][^"']+["']/g, "$1(")
    .replace(/(["'])([^"'`\s]*\w\.ts)\1/g, (all, _, name: string) => (counted(name) ? "0" : all));
  const why = ([
    ["globs worked out, not written at the call", /\b(ourText|ourCommands)\(/],
    ["names a source folder or file", /["'`](\.{0,2}\/)*(lib|cli|client|scripts)\/|\b(join|resolve)\([^)\n]*["'`](\.{0,2}\/)*(lib|cli|client|scripts)["'`]|["'`][^"'`\s]*\w\.ts["'`]/],
    ["works out the repository's root", /["'`](\.\.\/?)["'`]\s*[,)]/],
    ["imports by a computed path", /\bimport\(\s*(\/\*.*?\*\/\s*)?[^"'\s/)]/],
    ["builds the page", /\besbuild\b/],
  ] as const).find(([, r]) => r.test(code))?.[0];
  if (why) return why;
  return /child_process/.test(text) && /(?<![.\w])(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\((?!\s*["'](ffmpeg|ffprobe|uv)["'])/.test(code) ? "starts a program" : null;
}

/** A command of ours started with its file written out: `"tsx", "cli/sync-episode.ts"`. */
const STARTS = /["']tsx["']\s*,\s*["']([\w./-]+\.ts)["']/g;
/** Code of ours that builds the page from client/, starts a command it does not name (STARTS), or prints a command's own header (cli/help.ts): any source may count. */
const runsSource = (file: string, text: string): boolean => /\besbuild\b|["']tsx["']/.test(strip(text).replace(STARTS, "")) || file.endsWith("/cli/help.ts");

/** `import type … from` and `export type … from`: gone before the code runs. */
const TYPES_ONLY = /^[ \t]*(import|export)\s+type\s+(?!from\b)[^;"'`]*?\bfrom\s*["'][^"'\n]+["'];?/gm;

/** What a test file's result depends on: each part's name, as said to a reader, and its hash. */
export type Parts = Map<string, string>;
export const hashOfParts = (parts: Parts): string => sha([...parts].sort(([a], [b]) => (a < b ? -1 : 1)).map((p) => p.join(" ")).join("\n"));

interface Lock { packages?: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> }> }

/** No runner: for asking what a test imports and reads, not for keeping a pass. */
export const NO_RUNNER: Runner = { packages: [], of: () => ({ name: "", options: "", files: [] }) };

/** Reads each file once, so one instance is the tree at one moment. */
export class TestInputs {
  private readonly texts = new Map<string, { text: string; hash: string; imports: string[]; packages: string[]; words: Set<string>; env: string[]; lists: boolean }>();
  private readonly shared: Parts;
  private readonly fixtures: string[];
  private readonly lock: Lock;
  private readonly resolution: ts.ModuleResolutionCache;
  private readonly options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true, allowJs: true };

  /** `runner`: what the runner adds to a test file; `tier`: anything else that names the run. */
  constructor(private readonly root: string, private readonly runner: Runner = NO_RUNNER, tier = "", private readonly env: NodeJS.ProcessEnv = process.env) {
    this.resolution = ts.createModuleResolutionCache(root, (f) => f, this.options);
    this.lock = JSON.parse(this.read("package-lock.json") ?? "{}") as Lock;
    this.shared = new Map([["the tier", tier], ["node", `${process.version} ${process.platform}`], ...Object.keys(NOT_RUN).map((f): [string, string] => [f, sha(this.settings(f))])]);
    const fixtures = path.join(root, "test/fixtures");
    this.fixtures = fs.existsSync(fixtures) ? fs.readdirSync(fixtures).filter((f) => !/^(README|\.)/.test(f)) : [];
  }

  /** tsconfig.json or package.json, less what a run cannot feel. */
  private settings(f: string): string {
    const all = (ts.parseConfigFileTextToJson(f, this.read(f) ?? "{}").config ?? {}) as Record<string, unknown>;
    const compiler = Object.entries((all.compilerOptions ?? {}) as object).filter(([k]) => !NOT_COMPILED.includes(k));
    return JSON.stringify([...Object.entries(all).filter(([k]) => k !== "compilerOptions" && !NOT_RUN[f].includes(k)), compiler].sort());
  }

  private readonly packageHashes = new Map<string, string>();
  /** The versions package-lock.json gives a package and all it depends on. */
  private packageHash(name: string): string {
    let h = this.packageHashes.get(name);
    if (h !== undefined) return h;
    const all = this.lock.packages ?? {};
    const seen = new Set<string>();
    const todo: [string, string][] = [["", name]];
    for (let next = todo.pop(); next; next = todo.pop()) {
      const [from, dep] = next;
      // as node looks: beside the package that asks, then a folder up at a time
      let at = from;
      while (at && !all[`${at}/node_modules/${dep}`]) at = at.includes("/node_modules/") ? at.slice(0, at.lastIndexOf("/node_modules/")) : "";
      const found = at ? `${at}/node_modules/${dep}` : `node_modules/${dep}`;
      const p = all[found];
      if (!p || seen.has(found)) continue;
      seen.add(found);
      for (const d of Object.keys({ ...p.dependencies, ...p.optionalDependencies, ...p.peerDependencies })) todo.push([found, d]);
    }
    this.packageHashes.set(name, (h = seen.size ? sha([...seen].sort().map((k) => `${k} ${all[k].version} ${all[k].integrity ?? ""}`).join("\n")) : "none"));
    return h;
  }

  private read(f: string): string | null {
    const at = path.join(this.root, f);
    return fs.existsSync(at) ? fs.readFileSync(at, "utf8") : null;
  }

  private file(f: string) {
    let e = this.texts.get(f);
    if (!e) {
      const whole = fs.readFileSync(f, "utf8");
      const text = whole.replace(TYPES_ONLY, "");
      const found = CODE.test(f) ? ts.preProcessFile(text, true, true).importedFiles.map((i) => i.fileName) : [];
      const mocked = [...text.matchAll(/\b(?:vi\.\w+|importActual|importOriginal|original)\s*(?:<[^(]*>)?\(\s*["'](\.[^"']+)["']/g)].map((m) => m[1]);
      const code = strip(text);
      // a command it starts by name counts as one it imports: from the package's folder, where commands run
      const started = f.startsWith(path.join(this.root, "test") + path.sep) ? [] : [...code.matchAll(STARTS)].map((m) => path.join(this.root, m[1])).filter((to) => fs.existsSync(to));
      const imports = [...new Set([...found, ...mocked])].flatMap((name) => {
        const to = ts.resolveModuleName(name, f, this.options, ts.sys, this.resolution).resolvedModule?.resolvedFileName;
        return to && !to.includes("/node_modules/") ? [to] : [];
      }).concat(started);
      // imported, or named in a string as when it is started by name
      const packages = [...new Set([...found.filter((n) => /^[@\w]/.test(n) && !n.startsWith("node:")), ...[...code.matchAll(/["'`]((?:@[\w.-]+\/)?[\w.-]+)(?:\/[\w./-]*)?["'`]/g)].map((m) => m[1]).filter((n) => this.lock.packages?.[""] && n in { ...this.lock.packages[""].dependencies, ...(this.lock.packages[""] as { devDependencies?: object }).devDependencies })].map((n) => n.split("/").slice(0, n.startsWith("@") ? 2 : 1).join("/")))];
      // `env.NAME`, and a name in a string: some are read as env[name]
      const env = [...code.matchAll(/\benv\.([A-Z]\w+)|["'`]([A-Z][A-Z0-9_]{2,})["'`]/g)].map((m) => m[1] ?? m[2]).filter((n) => n !== "PATH");
      const lists = /\breaddir/.test(code) && /\bfixtures\b/i.test(code);
      this.texts.set(f, (e = { text, hash: sha(whole), imports, packages, words: wordsOf(code), env, lists }));
    }
    return e;
  }

  /** `file` and all it imports, absolute, in order. */
  closure(file: string): string[] {
    const seen = new Set<string>();
    const todo = [path.resolve(this.root, file)];
    for (let f = todo.pop(); f; f = todo.pop()) {
      if (seen.has(f)) continue;
      seen.add(f);
      todo.push(...this.file(f).imports);
    }
    return [...seen].sort();
  }

  /** The variables these files name that are set, in the environment or a .env file they read. */
  private settingsOf(files: string[]): [string, string][] {
    const fromFiles = files.includes(path.join(this.root, "lib/env.ts"))
      ? envFiles(this.env, this.root).filter((f) => fs.existsSync(f)).map((f) => parseEnvFile(fs.readFileSync(f, "utf8"))) : [];
    return [...new Set(files.flatMap((f) => this.file(f).env))].sort().flatMap((n): [string, string][] => {
      const value = [this.env, ...fromFiles].map((e) => e[n]).find((v) => v);
      return value ? [[`the setting ${n}`, /KEY|TOKEN|SECRET/.test(n) ? "set" : sha(value)]] : [];
    });
  }

  private tree(dir: string, want: (f: string) => boolean): string[] {
    const at = path.join(this.root, dir);
    if (!fs.existsSync(at)) return [];
    if (!fs.statSync(at).isDirectory()) return [at];
    return (fs.readdirSync(at, { recursive: true, encoding: "utf8" }))
      .filter((f) => !NOT_DATA.test(f) && want(f)).map((f) => path.join(at, f)).filter((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile()).sort();
  }
  private hashOf(files: string[]): string {
    return sha(files.map((f) => `${path.relative(this.root, f)} ${sha(fs.readFileSync(f))}`).join("\n"));
  }
  private readonly groups = new Map<string, string>();
  /** The hash of one file or folder of data. */
  private group(d: string): string {
    let h = this.groups.get(d);
    if (h === undefined) this.groups.set(d, (h = this.hashOf(this.tree(d, (f) => !d.startsWith("test") || !CODE.test(f)))));
    return h;
  }

  /** The files and folders of data a test can read. */
  data(test: string): string[] {
    const closure = this.files(test);
    const tests = closure.filter(this.isTest);
    const all = tests.some((f) => this.file(f).lists);
    const dirs = new Set(tests.map((f) => path.relative(this.root, path.dirname(f))));
    return [
      ...(tests.some((f) => this.file(f).words.has("ui-edit")) ? UI_EDIT_STATE : []),
      ...this.fixtures.filter((name) => all || tests.some((f) => this.file(f).words.has(name))).map((name) => `test/fixtures/${name}`),
      // data that sits beside test files: the folder's, whoever in it reads it
      ...[...dirs].filter((d) => d !== "test" && !d.startsWith("test/fixtures")),
      ...fs.readdirSync(path.join(this.root, "test"), { withFileTypes: true }).filter((f) => f.isFile() && !CODE.test(f.name)).map((f) => `test/${f.name}`),
      ...(fs.existsSync(path.join(this.root, path.dirname(test), "__snapshots__", `${path.basename(test)}.snap`)) ? [path.join(path.dirname(test), "__snapshots__", `${path.basename(test)}.snap`)] : []),
      ...DATA.filter((d) => closure.some((f) => this.file(f).words.has(path.basename(d)))),
    ];
  }

  /** Which of our tools a test can start are there, and which version: Homebrew's real path says. */
  private tools(files?: string[]): [string, string][] {
    return TOOLS.filter((t) => !files || files.some((f) => this.file(f).words.has(t))).map((t) => {
      const at = (this.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, t)).find((f) => fs.existsSync(f));
      return [`the program ${t}`, at ? fs.realpathSync(at) : "none"];
    });
  }

  private source?: string;
  /** The whole of lib/, cli/ and client/ (not what is built from them). */
  sourceHash(): string {
    return (this.source ??= this.hashOf(["lib", "cli", "client"].flatMap((d) => this.tree(d, (f) => !f.startsWith("dist")))));
  }

  /** What a test file names through test/our-files.ts, its helpers' calls included: `text` files as
   *  they are, `run` files with all they import. */
  private named(closure: string[]): { text: string[]; run: string[] } {
    const out = { text: [] as string[], run: [] as string[] };
    for (const f of closure) {
      if (!this.isTest(f)) continue;
      for (const [, call, globs] of strip(this.file(f).text).matchAll(DECLARED)) {
        const files = expand(this.root, [...globs.matchAll(/["']([^"']+)["']/g)].map((m) => m[1])).map((x) => path.join(this.root, x));
        if (call === "ourText") out.text.push(...files);
        else out.run.push(...files.flatMap((x) => this.closure(x)));
      }
    }
    return out;
  }
  private readonly isTest = (f: string): boolean => f.startsWith(path.join(this.root, "test") + path.sep) && f !== path.join(this.root, HELPER);

  /** The files the test's result depends on, or why they cannot be known. */
  private inputs(test: string): { files: string[] } | { why: string } {
    const closure = this.closure(test);
    let named: { text: string[]; run: string[] };
    try {
      named = this.named(closure);
    } catch (e) {
      return { why: (e as Error).message };
    }
    const files = new Set([...closure, ...named.run, ...named.text]);
    for (const f of closure.filter(this.isTest)) {
      const why = readsSource(this.file(f).text, (name) => {
        const real = [path.resolve(path.dirname(f), name), ...["", "lib", "cli", "client", "scripts", "test"].map((d) => path.join(this.root, d, name))].filter((x) => fs.existsSync(x));
        return real.every((x) => files.has(x));
      });
      if (why) return { why: path.join(this.root, test) === f ? why : `${path.relative(this.root, f)} ${why}` };
    }
    return { files: [...files].sort() };
  }

  private files(test: string): string[] {
    const i = this.inputs(test);
    return "why" in i ? this.closure(test) : i.files;
  }

  /** Why this test file always runs, or null when its result can be kept. */
  always(test: string): string | null {
    const i = this.inputs(test);
    return "why" in i ? i.why : null;
  }

  /** The parts every kind of test has: its files, the runner's for it, the packages and settings of both. */
  private common(test: string, files: string[]): Parts {
    const runner = this.runner.of(test);
    const all = [...new Set([...files, ...runner.files.flatMap((f) => this.closure(f))])].sort();
    return new Map([
      ...this.shared,
      ...(runner.name ? [[runner.name, sha(runner.options)] as const] : []),
      ...all.map((f): [string, string] => [path.relative(this.root, f), this.file(f).hash]),
      ...[...new Set([...this.runner.packages, ...all.flatMap((f) => this.file(f).packages)])].filter((n) => !isBuiltin(n)).sort().map((n): [string, string] => [`the package ${n}`, this.packageHash(n)]),
      ...this.settingsOf(all),
    ]);
  }

  /** Everything the test file's result depends on; null when it always runs. */
  parts(test: string): Parts | null {
    const i = this.inputs(test);
    if ("why" in i) return null;
    const ran = [...this.closure(test), ...this.named(this.closure(test)).run];
    const all = ran.some((f) => !f.includes("/test/") && runsSource(f, this.file(f).text));
    return new Map([...this.common(test, i.files), ...this.data(test).map((d): [string, string] => [d, this.group(d)]), ...this.tools(i.files), ...(all ? [["lib/, cli/ and client/ (it builds the page)", this.sourceHash()] as const] : [])]);
  }

  /** The hash of everything the test file's result depends on; null when it always runs. */
  hash(test: string): string | null {
    const p = this.parts(test);
    return p && hashOfParts(p);
  }

  /** Whether a change to one of `changed` (relative paths) can alter what this test reads by path. */
  reads(test: string, changed: string[]): boolean {
    const i = this.inputs(test);
    if ("why" in i || i.files.some((f) => changed.includes(path.relative(this.root, f)))) return true;
    const data = this.data(test);
    return changed.some((c) => !CODE.test(c) && data.some((d) => c === d || c.startsWith(`${d}/`)));
  }

  private app?: string[];
  /** The editor: its server, what the server builds or starts by name (the page, the workers of the save
   *  check and the shadow), and all they import. The other commands are not in it. */
  private editor(): string[] {
    if (this.app) return this.app;
    const files = new Set<string>();
    const todo = EDITOR.map((f) => path.join(this.root, f));
    for (let entry = todo.pop(); entry; entry = todo.pop()) {
      for (const f of this.closure(entry)) {
        if (files.has(f)) continue;
        files.add(f);
        if (!/\b(?:esbuild|bundledWorker)\b/.test(strip(this.file(f).text))) continue;
        for (const [, name] of strip(this.file(f).text).matchAll(/["']([\w./-]+\.ts)["']/g)) {
          todo.push(...[path.join(path.dirname(f), name), path.join(this.root, name)].filter((x) => fs.existsSync(x)));
        }
      }
    }
    return (this.app = [...files]);
  }

  /** A browser spec drives the whole editor, so all of that counts, and the data either names. */
  specParts(spec: string): Parts {
    const files = [...new Set([...this.closure(spec), ...this.editor()])].sort();
    const data = [
      ...this.fixtures.filter((n) => files.some((f) => this.isTest(f) && this.file(f).words.has(n))).map((n) => `test/fixtures/${n}`),
      ...DATA.filter((d) => files.some((f) => this.file(f).words.has(path.basename(d)))),
    ];
    return new Map([...this.common(spec, files), ...data.map((d): [string, string] => [d, this.group(d)]), ...this.tools()]);
  }
  specHash(spec: string): string {
    return hashOfParts(this.specParts(spec));
  }
}
