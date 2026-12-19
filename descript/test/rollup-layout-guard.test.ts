/**
 * The app's truncating energy layout ("app-truncating", lib/resolve-formatted-words.ts
 * EnergyLayout) is kept for the tests that pin the app-written fixtures, nothing else. Every
 * roll-up a tool writes is ours. This fails if a file under lib/, cli/ or client/ other than the
 * one that defines the layout names it.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "..");
const DEFINES = "lib/resolve-formatted-words.ts";

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

describe("the app's energy layout stays in tests", () => {
  it("nothing under lib/, cli/ or client/ asks for it", () => {
    const hits = ["lib", "cli", "client"]
      .flatMap((d) => files(join(ROOT, d)))
      .map((p) => relative(ROOT, p))
      .filter((p) => p !== DEFINES && readFileSync(join(ROOT, p), "utf8").includes("app-truncating"));
    expect(hits).toEqual([]);
  });
  it("the file that defines it still does (so this guard is looking for the right name)", () => {
    expect(readFileSync(join(ROOT, DEFINES), "utf8")).toContain('"app-truncating"');
  });
});
