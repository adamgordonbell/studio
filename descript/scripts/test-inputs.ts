/**
 * test-inputs.ts — what a test file's result depends on, as one hash (scripts/test-cached.ts).
 *
 * The hash covers file contents, never dates:
 *   - the test file and everything it imports, all the way down (type imports and the real module
 *     behind a `vi.mock` included), as TypeScript resolves it;
 *   - every file that is not code and that a test could read: all of test/ (fixtures), python/, the
 *     episode-format cases, the settings files at the top. Taken whole, not by name: tests build
 *     fixture paths from parts, and fixtures change about once in a hundred commits;
 *   - vitest's (or Playwright's) config and setup files with their imports, package-lock.json, the
 *     tier, node's version, which of ffmpeg, ffprobe and uv are installed (some tests skip without);
 *   - the values of the environment variables the code reads.
 *
 * A test that reads source as text, starts a program of ours, or imports by a computed path depends
 * on files no import names. Through test/our-files.ts it names them at the call, and they count: the
 * text of an `ourText` file, and an `ourCommands` file with all it imports. Any other way it has no
 * hash (`null`): it always runs.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expand } from "../test/our-files";

/** Data outside test/ that code or tests read. */
const DATA = ["python", "reference", "edit-defaults.yaml", "labels-contract.json", "cli.sh", "package.json", "package-lock.json", "tsconfig.json", "../episode-format"];
const NOT_DATA = /(^|\/)(node_modules|\.venv|__pycache__|\.DS_Store|\.pytest_cache|\.ruff_cache)(\/|$)/;
const CODE = /\.[cm]?tsx?$/;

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

/** Code of ours that builds the page from client/, starts another command, or prints a command's own header (cli/help.ts): any source may count. */
const runsSource = (file: string, text: string): boolean => /\besbuild\b|["']tsx["']/.test(strip(text)) || file.endsWith("/cli/help.ts");

/** Reads each file once, so one instance is the tree at one moment. */
export class TestInputs {
  private readonly texts = new Map<string, { text: string; hash: string; imports: string[]; env: string[] }>();
  private readonly shared: string;
  private readonly resolution: ts.ModuleResolutionCache;
  private readonly options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true, allowJs: true };

  /** `config`: the runner's config and setup files, relative to `root`; `tier`: anything else that names the run. */
  constructor(private readonly root: string, config: string[], tier: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.resolution = ts.createModuleResolutionCache(root, (f) => f, this.options);
    const tools = ["ffmpeg", "ffprobe", "uv"].map((t) => (env.PATH ?? "").split(path.delimiter).some((d) => fs.existsSync(path.join(d, t))));
    this.shared = sha([tier, process.version, process.platform, String(tools), this.data(), ...this.contents(config.flatMap((f) => this.closure(f)))].join("\n"));
  }

  private file(f: string) {
    let e = this.texts.get(f);
    if (!e) {
      const text = fs.readFileSync(f, "utf8");
      const found = CODE.test(f) ? ts.preProcessFile(text, true, true).importedFiles.map((i) => i.fileName) : [];
      const mocked = [...text.matchAll(/\b(?:vi\.\w+|importActual|importOriginal|original)\s*(?:<[^(]*>)?\(\s*["'](\.[^"']+)["']/g)].map((m) => m[1]);
      const imports = [...new Set([...found, ...mocked])].flatMap((name) => {
        const to = ts.resolveModuleName(name, f, this.options, ts.sys, this.resolution).resolvedModule?.resolvedFileName;
        return to && !to.includes("/node_modules/") ? [to] : [];
      });
      const env = [...text.matchAll(/\bprocess\.env\.(\w+)|\benv\.([A-Z]\w+)/g)].map((m) => m[1] ?? m[2]);
      this.texts.set(f, (e = { text, hash: sha(text), imports, env }));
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

  private contents(files: string[]): string[] {
    const env = [...new Set(files.flatMap((f) => this.file(f).env))].sort();
    return [...files.map((f) => `${path.relative(this.root, f)} ${this.file(f).hash}`), ...env.map((n) => `${n}=${this.env[n] ?? ""}`)];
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
  private data(): string {
    return this.hashOf([...this.tree("test", (f) => !CODE.test(f)), ...DATA.flatMap((d) => this.tree(d, () => true))]);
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

  /** Why this test file always runs, or null when its result can be kept. */
  always(test: string): string | null {
    const i = this.inputs(test);
    return "why" in i ? i.why : null;
  }

  /** The hash of everything the test file's result depends on; null when it always runs. */
  hash(test: string): string | null {
    const i = this.inputs(test);
    if ("why" in i) return null;
    const ran = [...this.closure(test), ...this.named(this.closure(test)).run];
    const all = ran.some((f) => !f.includes("/test/") && runsSource(f, this.file(f).text));
    return sha([this.shared, ...this.contents(i.files), all ? this.sourceHash() : ""].join("\n"));
  }

  /** Whether a change to one of `changed` (relative paths) can alter what this test reads by path. */
  reads(test: string, changed: string[]): boolean {
    const i = this.inputs(test);
    return "why" in i || i.files.some((f) => changed.includes(path.relative(this.root, f)));
  }

  /** A browser spec drives the whole server and page, so all of their source counts. */
  specHash(spec: string): string {
    return sha([this.shared, ...this.contents(this.closure(spec)), this.sourceHash()].join("\n"));
  }
}
