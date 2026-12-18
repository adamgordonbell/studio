/**
 * The text-layer brand (lib/text-layer.ts) holds only if nothing casts around it. Like the
 * clock markers, the mints are claims nobody checks, so they stay where a claim is true:
 *
 *   - the mints are called only by the two places words are first branded and the two
 *     converters (resolve-formatted-words.ts, clean-into-descript.ts) — tests may use them;
 *   - nothing in lib/, cli/ or client/ casts to a layer type with `as`;
 *   - a setTrackWords edit is built with setTrackWordsEdit, never as a literal (under `as Edit`
 *     a literal let any word list through).
 *
 * Patterns are assembled from fragments so this file never matches itself.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "..");
const SELF = join(__dirname, "text-layer-marks.test.ts");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (name === "dist" || name === "node_modules" || name === "fixtures") continue;
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(name) && full !== SELF) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** `file:line` for every line in `dirs` matching `re`, outside `allowed` (paths relative to ROOT). */
function hits(dirs: string[], re: RegExp, allowed: string[] = []): string[] {
  const out: string[] = [];
  for (const d of dirs) {
    for (const f of sourceFiles(join(ROOT, d))) {
      const rel = relative(ROOT, f);
      if (allowed.includes(rel)) continue;
      readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (re.test(line)) out.push(`${rel}:${i + 1}`);
      });
    }
  }
  return out;
}

const MINT = new RegExp("\\bas(Track|Seq)" + "Words\\s*[<(]");
const CAST = new RegExp("\\bas\\s+(unknown\\s+as\\s+)?(Track|Seq)" + "Word\\b|\\bas\\s+Ref" + "Words\\b");
const LITERAL = new RegExp("type:\\s*\"set" + "TrackWords\",");

describe("text-layer marks", () => {
  it("only the first brandings and the two converters mint layered words", () => {
    expect(hits(["lib", "cli", "client"], MINT, ["lib/text-layer.ts", "lib/resolve-formatted-words.ts", "lib/clean-into-descript.ts"])).toEqual([]);
  });

  it("no `as` cast to a layer type outside lib/text-layer.ts", () => {
    expect(hits(["lib", "cli", "client"], CAST, ["lib/text-layer.ts"])).toEqual([]);
  });

  it("setTrackWords edits come from setTrackWordsEdit", () => {
    expect(hits(["lib", "cli", "client", "test"], LITERAL, ["lib/store/types.ts"])).toEqual([]);
  });
});
