/** A path typed in another folder: `cli.sh` runs every command in this package's (cli/typed-path.ts). */
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseFlags } from "../cli/flags.js";
import { inputPath, outputPath } from "../cli/typed-path.js";

const TYPED_IN = path.join(import.meta.dirname, "setup");
const HERE = process.cwd();
beforeAll(() => {
  vi.stubEnv("STUDIO_CWD", TYPED_IN);
  return () => vi.unstubAllEnvs();
});

describe("a typed path", () => {
  it("to a file that is read: beside the person, else in the package, else as they meant it", () => {
    expect(inputPath("shared-docs-unchanged.ts")).toBe(path.join(TYPED_IN, "shared-docs-unchanged.ts"));
    expect(inputPath("package.json")).toBe(path.join(HERE, "package.json"));
    expect(inputPath("nowhere.md")).toBe(path.join(TYPED_IN, "nowhere.md"));
    expect(inputPath("/abs/x.md")).toBe("/abs/x.md");
  });
  it("to a file that is written: always beside the person, a folder's slash kept", () => {
    expect(outputPath("package.json")).toBe(path.join(TYPED_IN, "package.json"));
    expect(outputPath("cut.v2/")).toBe(path.join(TYPED_IN, "cut.v2") + "/");
  });
  it("in a file flag is resolved by the parser, each file of a list by itself", () => {
    const { options } = parseFlags(["--out", "review.md", "--draft=d.md", "--sources", "a.wav, package.json", "--name", "x"], { values: ["name"], reads: ["draft"], writes: ["out"], readLists: ["sources"] });
    expect(options).toEqual({ out: `${TYPED_IN}/review.md`, draft: `${TYPED_IN}/d.md`, sources: `${TYPED_IN}/a.wav,${HERE}/package.json`, name: "x" });
  });
});
