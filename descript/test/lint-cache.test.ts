import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codeStamp, lintCacheKey, readLintCache, writeLintCache } from "../lib/fst/lint-cache";

// A cached lint is served in place of a 20 s run, so the key has to move whenever anything the
// rules read moves. Each input gets a test that changing it is a miss.

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-cache-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const touch = (f: string, body: string, ageS = 0): void => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  const t = new Date(Date.now() - ageS * 1000);
  fs.utimesSync(f, t, t);
};

describe("lint cache", () => {
  const parts = () => ({ docHash: "h1", scope: null as unknown, code: "c1", dirs: [path.join(dir, "labels")], files: [path.join(dir, "pair.json"), path.join(dir, "draft.md")] });

  it("returns what was written for the same key, and nothing for another", () => {
    writeLintCache("p", "k1", { issues: [{ rule: "r", n: 1 }] }, dir);
    expect(readLintCache("p", "k1", dir)).toEqual({ issues: [{ rule: "r", n: 1 }] });
    expect(readLintCache("p", "k2", dir)).toBeNull();
    expect(readLintCache("other", "k1", dir)).toBeNull();
  });

  it("the key moves with the document, the scope and the code", () => {
    const base = lintCacheKey(parts());
    expect(lintCacheKey(parts())).toBe(base);
    expect(lintCacheKey({ ...parts(), docHash: "h2" })).not.toBe(base);
    expect(lintCacheKey({ ...parts(), scope: { seq: "a" } })).not.toBe(base);
    expect(lintCacheKey({ ...parts(), code: "c2" })).not.toBe(base);
  });

  it("the key moves when a label file changes, appears or goes", () => {
    touch(path.join(dir, "labels", "adam.labels.json"), "one", 100);
    const base = lintCacheKey(parts());
    touch(path.join(dir, "labels", "adam.labels.json"), "two!", 50);
    const changed = lintCacheKey(parts());
    expect(changed).not.toBe(base);
    touch(path.join(dir, "labels", "don.labels.json"), "x", 50);
    const added = lintCacheKey(parts());
    expect(added).not.toBe(changed);
    fs.rmSync(path.join(dir, "labels", "don.labels.json"));
    expect(lintCacheKey(parts())).toBe(changed);
  });

  it("the key moves when a paired draft is edited, or first appears", () => {
    const base = lintCacheKey(parts()); // neither file exists yet
    touch(path.join(dir, "draft.md"), "> a: hi", 100);
    const withDraft = lintCacheKey(parts());
    expect(withDraft).not.toBe(base);
    touch(path.join(dir, "draft.md"), "> a: hi there", 50);
    expect(lintCacheKey(parts())).not.toBe(withDraft);
  });

  it("the code stamp moves when any source file under the folders is edited", () => {
    touch(path.join(dir, "src", "a.ts"), "1", 100);
    touch(path.join(dir, "src", "deep", "b.ts"), "1", 100);
    touch(path.join(dir, "src", "notes.md"), "1", 100);
    const base = codeStamp([path.join(dir, "src")]);
    touch(path.join(dir, "src", "notes.md"), "2", 50);
    expect(codeStamp([path.join(dir, "src")])).toBe(base);
    touch(path.join(dir, "src", "deep", "b.ts"), "22", 50);
    expect(codeStamp([path.join(dir, "src")])).not.toBe(base);
  });
});
