/**
 * The text-layer brand (lib/text-layer.ts) holds only if nothing casts around it. Like the
 * clock markers, the mints are claims nobody checks, so they stay where a claim is true:
 *
 *   - the mints are called only where words first get a layer — the recording's alignment as
 *     the document is read (doc-helpers.ts, sequence-alignment.ts), track and sequence words
 *     (resolve-formatted-words.ts), composition words (comp-words.ts) — and by the converter
 *     back from sequence to track (clean-into-descript.ts), and the recording's words no clip
 *     plays (recording-words.ts); tests may use them;
 *   - nothing in lib/, cli/ or client/ casts to a layer type with `as`;
 *   - a setTrackWords edit is built with setTrackWordsEdit, never as a literal (under `as Edit`
 *     a literal let any word list through);
 *   - no site is left marked undecided: code that serves more than one layer says which one at
 *     the call (a layer tag, as the carve and the anchor re-placement take), so its words are typed.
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

const MINT = new RegExp("\\bas(Raw|Track|Seq|Comp)" + "Words\\s*[<(]");
const CAST = new RegExp("\\bas\\s+(unknown\\s+as\\s+)?(Raw|Track|Seq|Comp)" + "Word\\b|\\bas\\s+Ref" + "Words\\b");
const MINTERS = [
  "lib/text-layer.ts",
  "lib/doc-helpers.ts",
  "lib/store/clip-text.ts",
  "lib/store/sequence-alignment.ts",
  "lib/resolve-formatted-words.ts",
  "lib/comp-words.ts",
  "lib/clean-into-descript.ts",
  "lib/recording-words.ts",
];
const UNDECIDED = new RegExp("text-layer:\\s*" + "undecided");
const LITERAL = new RegExp("type:\\s*\"set" + "TrackWords\",");

describe("text-layer marks", () => {
  it("only the first brandings and the converters mint layered words", () => {
    expect(hits(["lib", "cli", "client"], MINT, MINTERS)).toEqual([]);
  });

  it("raw words are minted only as the document is read", () => {
    const re = new RegExp("\\basRaw" + "Words\\s*\\(");
    expect(hits(["lib", "cli", "client"], re, ["lib/text-layer.ts", "lib/doc-helpers.ts", "lib/store/clip-text.ts"])).toEqual([]);
  });

  it("composition words are minted only by the composition crossing", () => {
    const re = new RegExp("\\basComp" + "Words\\s*\\(");
    expect(hits(["lib", "cli", "client"], re, ["lib/text-layer.ts", "lib/comp-words.ts"])).toEqual([]);
  });

  it("no `as` cast to a layer type outside lib/text-layer.ts", () => {
    expect(hits(["lib", "cli", "client"], CAST, ["lib/text-layer.ts"])).toEqual([]);
  });

  it("no site is marked undecided about its words' layer", () => {
    expect(hits(["lib", "cli", "client"], UNDECIDED)).toEqual([]);
  });

  it("setTrackWords edits come from setTrackWordsEdit", () => {
    expect(hits(["lib", "cli", "client", "test"], LITERAL, ["lib/recording-words.ts"])).toEqual([]);
  });
});
