/** Which test files run alone (test/setup/patches-globals.ts): one that replaces a module or a global, itself or through a helper. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { patchesGlobals } from "./setup/patches-globals.js";

const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "patches-globals-")), "test");
fs.mkdirSync(dir);
afterAll(() => fs.rmSync(path.dirname(dir), { recursive: true }));
const file = (name: string, text: string): string => {
  fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
};

it.each([
  'vi.mock("../lib/a.js", () => ({}));',
  "vi.resetModules();",
  'vi.stubGlobal("fetch", f);',
  "vi.useFakeTimers();",
  'process.env.FST_CHAIN_DIR = root;',
  'process.env["HOME"] ??= root;',
  "delete process.env.HOME;",
  'process.argv = ["node", "x"];',
  "console.log = () => {};",
  "globalThis.fetch = f;",
  'glob("a/*"); vi.mock("../lib/a.js"); glob("b/**/x");',
  'Object.defineProperty(globalThis, "crypto", { value });',
])("alone: %s", (line) => {
  expect(patchesGlobals(file("a.test.ts", line))).toBe(true);
});

it.each([
  'expect(process.env.HOME === "x").toBe(true);',
  "const f = (e = process.env.HOME) => e;",
  "vi.spyOn(console, 'log');",
  "// vi.mock is not used here",
  "/* process.argv = [] */",
])("shares: %s", (line) => {
  expect(patchesGlobals(file("b.test.ts", line))).toBe(false);
});

it("alone: a file whose helper does it, at any depth", () => {
  file("deep.ts", 'vi.mock("../lib/a.js");');
  file("helper.ts", 'import { x } from "./deep.js";');
  expect(patchesGlobals(file("c.test.ts", 'import { y } from "./helper.js";'))).toBe(true);
});
