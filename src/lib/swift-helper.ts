// Studio's Swift helpers (src/tools/helpers/*.swift): the programs that ask Apple Vision and Core ML. Each is compiled on first
// use and kept in ~/.cache/studio/bin under a hash of its source, so an edit to the source compiles a new one and
// every checkout with the same source shares it. prep/prep-headroom.py (matte_binary) keeps person-matte in the
// same place by the same rule: change the path or the tag in both.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempName } from "./atomic";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The binary of `src/tools/helpers/<name>.swift`, compiled once per version of its source. Needs swiftc; a failed compile throws
 * `Unavailable` with why. The caller checks the platform first: what a helper needs of it differs.
 */
export function swiftHelper(name: string, Unavailable: new (why: string) => Error): string {
  const source = path.join(STUDIO_ROOT, "src/tools/helpers", `${name}.swift`);
  const tag = crypto.createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 12);
  const dir = path.join(os.homedir(), ".cache", "studio", "bin");
  const bin = path.join(dir, `${name}-${tag}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const tmp = tempName(bin);
  const r = spawnSync("xcrun", ["swiftc", "-O", source, "-o", tmp], { encoding: "utf-8" });
  if (r.status !== 0) {
    rmSync(tmp, { force: true });
    throw new Unavailable(`swiftc failed: ${(r.stderr?.trim() ? r.stderr : (r.error?.message ?? "")).slice(0, 400)}`);
  }
  renameSync(tmp, bin);
  return bin;
}
