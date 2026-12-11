import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

// Tombstone for the deleted legacy FST string client (frontend-migration cleanup).
// Fails if any deleted-machinery pattern reappears, so the cleanup can't silently
// regress. Patterns are assembled from fragments so this file never matches itself.
//
// The scanned surfaces are the descript root's cli/, client/, and test/ dirs.

const ROOT = join(__dirname, "..");

// Build patterns at runtime so the literals aren't present in this file's own text.
const DERIVE_LOCAL = "DERIVE" + "_LOCAL";
const SEGMENTS_FETCH = '"/' + "segments";
const UI_LEGACY = "ui=" + "legacy";

/** Collect every source file under `dir`, skipping build output + deps. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (name === "dist" || name === "node_modules") continue;
      const full = join(d, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (/\.(ts|tsx|js|mjs|cjs|html)$/.test(name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** Files in `dirs` (relative to ROOT) that contain `needle`, excluding this test. */
function offenders(dirs: string[], needle: string): string[] {
  const self = join(__dirname, "no-legacy-remnants.test.ts");
  const hits: string[] = [];
  for (const rel of dirs) {
    for (const file of sourceFiles(join(ROOT, rel))) {
      if (file === self) continue;
      if (readFileSync(file, "utf-8").includes(needle)) hits.push(file);
    }
  }
  return hits;
}

describe("no legacy string-client remnants", () => {
  it(`no ${DERIVE_LOCAL} rollback flag in client/`, () => {
    expect(offenders(["client"], DERIVE_LOCAL)).toEqual([]);
  });

  it(`nothing fetches the deleted /segments route (client/, test/, cli/)`, () => {
    expect(offenders(["client", "test", "cli"], SEGMENTS_FETCH)).toEqual([]);
  });

  it(`no ${UI_LEGACY} references in cli/, client/, test/`, () => {
    expect(offenders(["cli", "client", "test"], UI_LEGACY)).toEqual([]);
  });

  it("cli/fst-html.ts is trimmed to the chrome shell (< 400 lines)", () => {
    const lines = readFileSync(join(ROOT, "cli/fst-html.ts"), "utf-8").split("\n").length;
    expect(lines).toBeLessThan(400);
  });
});
