/** What makes a kept pass stale (scripts/test-inputs.ts): a change to anything the test can reach, and nothing else. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TestInputs } from "../scripts/test-inputs.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-inputs-"));
afterAll(() => fs.rmSync(dir, { recursive: true }));

const FILES: Record<string, string> = {
  "vitest.config.ts": `import "./test/setup/s";`,
  "test/setup/s.ts": "export {};",
  "test/a.test.ts": `const f = "fixtures/x.json"; import { h } from "./helper.js"; vi.mock("../lib/mocked.js", async (orig) => ({ ...(await orig()) })); h();`,
  "test/helper.ts": `import { deep } from "../lib/one.js"; export const h = deep;`,
  "test/fixtures/x.json": "{}",
  "test/fixtures/116/116.debackup": "{}",
  "test/fixtures/120/a.wav": "",
  "test/fixtures/120/b.json": "{}",
  "test/names-one.test.ts": `import { load } from "./load.js"; for (const ep of ["116"]) load(ep);`,
  "test/lists.test.ts": `const at = join(__dirname, "fixtures"); for (const f of readdirSync(at)) load(f);`,
  "test/load.ts": "export const load = (ep) => readFileSync(join(__dirname, `fixtures/${ep}/${ep}.debackup`));",
  "test/beside/b.test.ts": "readFileSync(join(__dirname, `${name}.json`));",
  "test/beside/data.json": "{}",
  "test/page-reader.test.ts": `import { r } from "../lib/reads.js";`,
  "lib/reads.ts": `import { env } from "./env.js"; export const r = () => ["python", "ffmpeg", env("NAMED_SETTING"), env("API_KEY")];`,
  "lib/env.ts": "export const env = (n) => process.env[n];",
  "python/tile.py": "",
  "cli.sh": "",
  "test/spawns.test.ts": `import { execFile } from "node:child_process"; execFile(tool, []);`,
  "test/walks.test.ts": `const src = readFileSync(join(__dirname, "../lib/one.ts"), "utf8");`,
  "test/computed.test.ts": "await import(`${file}?run=1`);",
  "test/names.test.ts": `import { ourText, ourCommands } from "./our-files.js"; ourText("lib/one.ts"); ourText("client/**"); const c = ourCommands("cli/run.ts"); c.load("run");`,
  "test/names-badly.test.ts": `import { ourText } from "./our-files.js"; ourText(...globs);`,
  "test/names-and-reads.test.ts": `import { ourText } from "./our-files.js"; ourText("lib/one.ts"); fs.readFileSync("../lib/two.ts");`,
  "test/names-what-it-has.test.ts": `import { ourText } from "./our-files.js"; const f = "lib/one.ts"; ourText("lib/one.ts")[f]; expect("none-of-ours.ts");`,
  "test/names-nothing.test.ts": `import { ourText } from "./our-files.js"; ourText("lib/gone.ts");`,
  "test/our-files.ts": `export const ourText = (...g) => g; export const ourCommands = (f) => import(f);`,
  "test/page.test.ts": `import { page } from "../cli/page.js";`,
  "lib/one.ts": `import type { T } from "./types.js"; export { deep } from "./two.js"; export const k = process.env.SOME_SETTING;`,
  "lib/two.ts": "export const deep = () => 1;",
  "lib/types.ts": "export type T = 1;",
  "lib/mocked.ts": "export const m = 1;",
  "lib/unrelated.ts": "export const u = 1;",
  "cli/page.ts": `import { build } from "esbuild"; export const page = () => build;`,
  "client/main.ts": "export {};",
  "cli/run.ts": `import { u } from "../lib/unrelated.js"; u;`,
  "package-lock.json": "{}",
  "package.json": `{"type":"module","scripts":{"a":"b"}}`,
};
const write = (f: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), text);
};
for (const [f, text] of Object.entries(FILES)) write(f, text);

const hash = (test = "test/a.test.ts", { tier = "default", env = {} as NodeJS.ProcessEnv } = {}) => new TestInputs(dir, ["vitest.config.ts"], tier, env).hash(test);
/** The hash with one byte added to `file`, which is then put back. */
function withChange(file: string, test?: string) {
  write(file, `${FILES[file]} `);
  try {
    return hash(test);
  } finally {
    write(file, FILES[file]);
  }
}

describe("the hash of a test file's inputs", () => {
  it("is the same for the same content, whatever the dates", () => {
    const was = hash();
    expect(was).toMatch(/^[0-9a-f]{40}$/);
    fs.utimesSync(path.join(dir, "lib/two.ts"), 1, 1);
    expect(hash()).toBe(was);
  });

  it.each(["test/a.test.ts", "test/helper.ts", "lib/one.ts", "lib/two.ts", "lib/types.ts", "lib/mocked.ts", "test/fixtures/x.json", "vitest.config.ts", "test/setup/s.ts", "package-lock.json"])("changes with a byte of %s", (file) => {
    expect(withChange(file)).not.toBe(hash());
  });

  it.each(["lib/unrelated.ts", "test/walks.test.ts", "client/main.ts"])("does not change with %s, which the test cannot reach", (file) => {
    expect(withChange(file)).toBe(hash());
  });

  it("changes with the tier, and with a setting the code reads, not with another", () => {
    expect(hash(undefined, { tier: "exact" })).not.toBe(hash());
    expect(hash(undefined, { env: { SOME_SETTING: "1" } })).not.toBe(hash());
    expect(hash(undefined, { env: { OTHER: "1" } })).toBe(hash());
  });

  describe("of the data a test can read", () => {
    const changes = (file: string, test: string) => withChange(file, test) !== hash(test);
    it.each<[string, string, boolean]>([
      ["test/names-one.test.ts", "test/fixtures/116/116.debackup", true], // said by the test, opened by its helper
      ["test/names-one.test.ts", "test/fixtures/120/b.json", false],
      ["test/names-one.test.ts", "test/beside/data.json", false],
      ["test/names-one.test.ts", "python/tile.py", false],
      ["test/names-one.test.ts", "cli.sh", false],
      ["test/lists.test.ts", "test/fixtures/116/116.debackup", true], // lists the folder: every fixture
      ["test/lists.test.ts", "test/fixtures/120/b.json", true],
      ["test/beside/b.test.ts", "test/beside/data.json", true],
      ["test/page-reader.test.ts", "python/tile.py", true], // said by the code it imports
      ["test/page-reader.test.ts", "cli.sh", false],
    ])("%s, a change to %s: %s", (test, file, want) => expect(changes(file, test)).toBe(want));

    it("knows a setting read by its name in a string; of a key, only that it is set", () => {
      const of = (env: NodeJS.ProcessEnv) => hash("test/page-reader.test.ts", { env });
      expect(of({ NAMED_SETTING: "1" })).not.toBe(of({}));
      expect(of({ API_KEY: "a" })).not.toBe(of({}));
      expect(of({ API_KEY: "a" })).toBe(of({ API_KEY: "b" }));
    });
    it("counts a tool for a test that says its name", () => {
      const bin = path.join(dir, "bin");
      write("bin/ffmpeg", "");
      expect(hash("test/page-reader.test.ts", { env: { PATH: bin } })).not.toBe(hash("test/page-reader.test.ts"));
      expect(hash("test/a.test.ts", { env: { PATH: bin } })).toBe(hash("test/a.test.ts"));
    });
    it("does not change with a script added to package.json, but does with the rest of it", () => {
      const was = hash();
      write("package.json", `{"type":"module","scripts":{"a":"b","c":"d"}}`);
      expect(hash()).toBe(was);
      write("package.json", `{"scripts":{"a":"b"}}`);
      expect(hash()).not.toBe(was);
      write("package.json", FILES["package.json"]);
    });
  });

  it("counts all source for a test of code that builds the page", () => {
    expect(withChange("client/main.ts", "test/page.test.ts")).not.toBe(hash("test/page.test.ts"));
  });

  describe("of files named through test/our-files.ts", () => {
    const test = "test/names.test.ts";
    it.each(["lib/one.ts", "client/main.ts", "cli/run.ts", "lib/unrelated.ts"])("changes with a byte of %s", (file) => {
      expect(withChange(file, test)).not.toBe(hash(test));
    });
    it("does not change with what a file read only as text imports", () => {
      expect(withChange("lib/two.ts", test)).toBe(hash(test));
    });
    it("changes when a folder it names gains a file", () => {
      const was = hash(test);
      write("client/new.ts", "");
      expect(hash(test)).not.toBe(was);
      fs.rmSync(path.join(dir, "client/new.ts"));
    });
    it("may say the name of a file that counts already, or that is none of ours", () => {
      expect(hash("test/names-what-it-has.test.ts")).not.toBeNull();
    });
  });

  it.each(["test/spawns.test.ts", "test/walks.test.ts", "test/computed.test.ts", "test/names-badly.test.ts", "test/names-and-reads.test.ts", "test/names-nothing.test.ts"])("%s has none: it reaches files no import names", (file) => {
    expect(hash(file)).toBeNull();
  });
});

describe("this repository's tests", () => {
  const root = path.join(__dirname, "..");
  const inputs = new TestInputs(root, ["vitest.config.ts"], "default");

  it("one that reads source counts what it reads", () => {
    for (const [test, file] of [["finding-span-clock", "lib/lint/rules/alignment-suspect-gap.ts"], ["cli-flags", "cli/swap.ts"], ["transcript-commands-gate", "cli/insert-words.ts"], ["problems-command", "lib/problem-loop.ts"]]) {
      expect(inputs.reads(`test/${test}.test.ts`, [file]), test).toBe(true);
      expect(inputs.hash(`test/${test}.test.ts`), test).not.toBeNull();
    }
  });

  it("a browser test depends on the editor, not on the other commands", () => {
    const was = inputs.specHash("test/fst-problems-panel.spec.ts");
    const editor = (inputs as unknown as { editor(): string[] }).editor().map((f) => path.relative(root, f));
    expect(was).toMatch(/^[0-9a-f]{40}$/);
    for (const f of ["cli/fst-serve.ts", "client/widgets/problems.ts", "cli/fst-save-check-worker.ts", "lib/store/apply-edits.ts", "lib/lint/index.ts"]) expect(editor).toContain(f);
    for (const f of ["cli/edit-project.ts", "cli/help.ts", "lib/build/build-composition.ts", "lib/comp-roundtrip/push.ts"]) expect(editor).not.toContain(f);
  });

  it("an undo test reaches the edit engine, through its helpers", () => {
    expect(inputs.hash("test/timing-check.test.ts")).not.toBeNull();
    expect(inputs.closure("test/timing-check.test.ts")).toContain(path.join(root, "lib/store/apply-edits.ts"));
  });
});
