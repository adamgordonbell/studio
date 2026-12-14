// `just prep outpaint` (scripts/outpaint, a uv script; docs/photo-cards.md § Outpainting) fails loudly when it makes
// nothing: an environment that cannot import its packages, or a run that ends without a candidate.
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");

describe("prep outpaint, failing loudly", () => {
  it("names the fix when its environment cannot import google.genai (a uv build stopped part way)", () => {
    // the system Python has none of the script's packages, as uv's half-made environment had none
    const r = spawnSync("python3", ["-I", path.join(ROOT, "scripts", "outpaint"), "x.png", "--top", "10%"], {
      encoding: "utf-8",
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/outpaint: .*cannot import/);
    expect(r.stderr).toMatch(/uv run --refresh --script/);
  });

  it("exits non-zero when the run ends without a candidate sheet, though the script exited 0", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "outpaint-"));
    // a uv that runs nothing and exits 0: what the Temporal showcase saw
    const bin = path.join(dir, "bin");
    spawnSync("mkdir", [bin]);
    writeFileSync(path.join(bin, "uv"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "uv"), 0o755);
    const img = path.join(dir, "race.jpg");
    writeFileSync(img, "");
    const r = spawnSync("bash", [path.join(ROOT, "scripts", "prep-cli.sh"), "outpaint", img, "--top", "10%"], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/made no candidates: race-ext-sheet.jpg is not in /);
  });
});
