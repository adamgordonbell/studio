// Where a Swift helper's binary is kept, and when it is compiled (src/lib/swift-helper.ts). The compiler is a shell
// script standing in for xcrun, alone on PATH, and HOME is a temporary folder: swiftc never runs.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempName } from "../src/lib/atomic";
import { swiftHelper } from "../src/lib/swift-helper";
import { ensureLift, LiftUnavailableError } from "../src/tools/subject-lift";

const SOURCE = path.resolve(import.meta.dirname, "../src/tools/helpers/ocr-text.swift");

class ReaderUnavailableError extends Error {
  constructor(why: string) {
    super(`no reader here: ${why}`);
  }
}

let home: string;
let calls: string;
const binDir = () => path.join(home, ".cache", "studio", "bin");
const compiles = () => (existsSync(calls) ? readFileSync(calls, "utf-8").trim().split("\n") : []);

/** An xcrun that notes its arguments, then runs `body` ($5 is the file to write). */
function fakeXcrun(body: string): void {
  writeFileSync(path.join(home, "path", "xcrun"), `#!/bin/sh\necho "$@" >> "${calls}"\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "studio-swift-"));
  calls = path.join(home, "calls");
  mkdirSync(path.join(home, "path"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", path.join(home, "path"));
});
afterEach(() => vi.unstubAllEnvs());

describe("swiftHelper", () => {
  it("compiles a helper once, into ~/.cache/studio/bin under a hash of its source", () => {
    fakeXcrun('echo binary > "$5"');
    const tag = crypto.createHash("sha256").update(readFileSync(SOURCE)).digest("hex").slice(0, 12);
    const bin = path.join(binDir(), `ocr-text-${tag}`);
    expect(swiftHelper("ocr-text", ReaderUnavailableError)).toBe(bin);
    expect(readFileSync(bin, "utf-8")).toBe("binary\n");
    expect(readdirSync(binDir())).toEqual([path.basename(bin)]);

    expect(swiftHelper("ocr-text", ReaderUnavailableError)).toBe(bin);
    expect(compiles()).toEqual([`swiftc -O ${SOURCE} -o ${tempName(bin)}`]);
  });

  it("throws the caller's error with what the compiler said, and tries again next time", () => {
    fakeXcrun("echo 'error: no such module' >&2\nexit 1");
    const run = () => swiftHelper("ocr-text", ReaderUnavailableError);
    expect(run).toThrow(ReaderUnavailableError);
    expect(run).toThrow("no reader here: swiftc failed: error: no such module");
    expect(readdirSync(binDir())).toEqual([]);
    expect(compiles()).toHaveLength(2);
  });

  it("throws the caller's error when there is no xcrun to run", () => {
    const run = () => swiftHelper("ocr-text", ReaderUnavailableError);
    expect(run).toThrow(ReaderUnavailableError);
    expect(run).toThrow("no reader here: swiftc failed: spawnSync xcrun ENOENT");
  });
});

describe.skipIf(process.platform !== "darwin")("a helper that fails (ensureLift)", () => {
  const lift = (mode: number, body = "") => {
    fakeXcrun(`printf '#!/bin/sh\\n${body}\\n' > "$5"; /bin/chmod ${mode.toString(8)} "$5"`);
    const image = path.join(home, "cup.png");
    writeFileSync(image, "a cup");
    return () => ensureLift(image, path.join(home, "analysis"));
  };
  it("says why it could not start", () => {
    const run = lift(0o644);
    expect(run).toThrow(LiftUnavailableError);
    expect(run).toThrow("EACCES");
  });
  it("says what it said", () => {
    expect(lift(0o755, "echo no such model >&2; exit 1")).toThrow("no such model");
  });
  it("says Vision failed when it said nothing", () => {
    expect(lift(0o755, "exit 1")).toThrow("Vision failed");
  });
});
