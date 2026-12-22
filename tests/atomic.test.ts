// Files written whole (src/lib/atomic.ts), and what goes through it: two processes writing one file each have a
// temporary name of their own.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempName, writeFileAtomic, writeJsonAtomic } from "../src/lib/atomic";
import { matteIndexFile, matteIndexFor } from "../src/tools/matte";

const folder = () => mkdtempSync(path.join(os.tmpdir(), "atomic-"));

describe("writeFileAtomic", () => {
  it("writes the content as given, a JSON file as one line, and leaves no temporary", () => {
    const dir = folder();
    writeFileAtomic(path.join(dir, "a.txt"), "no newline");
    writeJsonAtomic(path.join(dir, "b.json"), { a: [1, 2] });
    expect(readFileSync(path.join(dir, "a.txt"), "utf-8")).toBe("no newline");
    expect(readFileSync(path.join(dir, "b.json"), "utf-8")).toBe('{"a":[1,2]}\n');
    expect(readdirSync(dir).sort()).toEqual(["a.txt", "b.json"]);
  });

  it("names the temporary for the process, beside the file", () => {
    const mine = tempName("/store/person.json");
    const pid = vi.spyOn(process, "pid", "get").mockReturnValue(process.pid + 1);
    const theirs = tempName("/store/person.json");
    pid.mockRestore();
    expect(mine).not.toBe(theirs);
    expect(path.dirname(mine)).toBe("/store");
  });

  it("leaves the file as it was, and no temporary, when the write fails", () => {
    const dir = folder();
    const kept = path.join(dir, "kept.json");
    writeFileSync(kept, "old");
    chmodSync(dir, 0o555);
    try {
      expect(() => {
        writeFileAtomic(kept, "new");
      }).toThrow("EACCES");
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(readFileSync(kept, "utf-8")).toBe("old");
    // the write lands and the rename fails: a folder is in the way
    mkdirSync(path.join(dir, "taken", "x"), { recursive: true });
    expect(() => {
      writeFileAtomic(path.join(dir, "taken"), "new");
    }).toThrow();
    expect(readdirSync(dir).sort()).toEqual(["kept.json", "taken"]);
  });
});

describe("a matte index written while another process writes it", () => {
  it("leaves the other process's temporary file alone", () => {
    const store = folder();
    const file = matteIndexFile(store, "balanced");
    writeFileSync(`${file}.tmp`, "half of the oth"); // the one name every process used
    matteIndexFor("head.mp4", { store, hash: "abc", quality: "balanced" });
    expect(readFileSync(`${file}.tmp`, "utf-8")).toBe("half of the oth");
    expect(readFileSync(file, "utf-8")).toMatch(/^\{.*\}\n$/);
    expect(readdirSync(store).sort()).toEqual([path.basename(file), `${path.basename(file)}.tmp`]);
  });
});
