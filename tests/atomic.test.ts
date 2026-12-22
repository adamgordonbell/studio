// Files written whole (src/lib/atomic.ts), and what goes through it: two processes writing one file each have a
// temporary name of their own.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeFileAtomic, tempName, writeFileAtomic, writeJsonAtomic } from "../src/lib/atomic";
import { ensureDepthSlices } from "../src/tools/depth-map";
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

describe("makeFileAtomic", () => {
  it("gives the program a path of this process's own with the file's extension, and leaves no temporary", () => {
    const dir = folder();
    const file = path.join(dir, "plate.png");
    const seen: string[] = [];
    const make = (tmp: string) => {
      seen.push(tmp);
      expect(existsSync(file)).toBe(seen.length > 1); // the file is not touched until the program is done
      writeFileSync(tmp, "picture");
      return "its output";
    };
    expect(makeFileAtomic(file, make)).toBe("its output");
    const pid = vi.spyOn(process, "pid", "get").mockReturnValue(process.pid + 1);
    makeFileAtomic(file, make);
    pid.mockRestore();
    expect(seen[0]).not.toBe(seen[1]);
    for (const tmp of seen) expect([path.dirname(tmp), path.extname(tmp)]).toEqual([dir, ".png"]);
    expect(readdirSync(dir)).toEqual(["plate.png"]);
  });

  it("leaves the file as it was, and no temporary, when the program fails or writes nothing", () => {
    const dir = folder();
    const file = path.join(dir, "plate.png");
    writeFileSync(file, "old");
    expect(() =>
      makeFileAtomic(file, (tmp) => {
        writeFileSync(tmp, "half");
        throw new Error("no such filter");
      }),
    ).toThrow("no such filter");
    expect(() => {
      makeFileAtomic(file, () => undefined);
    }).toThrow("ENOENT");
    expect(readFileSync(file, "utf-8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["plate.png"]);
  });
});

describe("a picture made while another process makes it", () => {
  it("leaves the other process's temporary file alone", () => {
    // stand-ins for ffprobe and ffmpeg: a 16×16 grey picture, read or written
    const bin = folder();
    const script = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    script("ffprobe", `echo '{"streams":[{"width":16,"height":16,"pix_fmt":"gray"}]}'`);
    script("ffmpeg", `for o in "$@"; do :; done; if [ "$o" = - ]; then printf '%0256d' 0; else echo made > "$o"; fi`);
    const dir = folder();
    const depth = path.join(dir, "depth.png");
    writeFileSync(depth, "a depth map");
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const [first] = ensureDepthSlices(depth, dir);
      const theirs = `${first.file}.tmp.png`; // the one name every process used
      writeFileSync(theirs, "half of the oth");
      rmSync(first.file);
      ensureDepthSlices(depth, dir);
      expect(readFileSync(theirs, "utf-8")).toBe("half of the oth");
      expect(readFileSync(first.file, "utf-8")).toBe("made\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("a matte index written while another process writes it", () => {
  it("leaves the other process's temporary file alone", () => {
    vi.stubEnv("STUDIO_ANALYSIS_HOME", folder()); // the analysis lock's
    const store = folder();
    const file = matteIndexFile(store, "balanced");
    writeFileSync(`${file}.tmp`, "half of the oth"); // the one name every process used
    matteIndexFor("head.mp4", { store, hash: "abc", quality: "balanced" });
    vi.unstubAllEnvs();
    expect(readFileSync(`${file}.tmp`, "utf-8")).toBe("half of the oth");
    expect(readFileSync(file, "utf-8")).toMatch(/^\{.*\}\n$/);
    expect(readdirSync(store).sort()).toEqual([path.basename(file), `${path.basename(file)}.tmp`]);
  });
});
