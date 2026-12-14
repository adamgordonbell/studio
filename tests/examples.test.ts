// Every script under examples/ and fixtures/, compiled by the real pipeline and held to its committed output
// (lock/<script>.composition.json, which compile rewrites). A change that moves a cut, a crop or a layer in any
// example shows up here as a diff of that file. It replaces the old golden test, which compared a compile against
// the previous compile's cache and so guarded nothing after the cache moved.
//
//   just test-examples           (not part of `just test`: it needs the footage, and a deck example may capture)
//   just test-examples --update  keep the new lock files after a change you meant; `git diff */*/lock` is the review
//
// A script whose footage is not on this machine is skipped by name (`just motion data-pull <example>` fetches it).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadScript, scriptsOf, STUDIO_YAML } from "../src/project";

const ROOT = path.resolve(__dirname, "..");
const mode = process.env.EXAMPLES;
const run = mode ? describe : describe.skip;

function projects(): string[] {
  return ["examples", "fixtures"].flatMap((top) =>
    fs
      .readdirSync(path.join(ROOT, top))
      .map((name) => path.join(ROOT, top, name))
      .filter((dir) => fs.existsSync(path.join(dir, STUDIO_YAML))),
  );
}

/** The script's videos that are not on disk (a DVC pointer without its file, or a link to nowhere). */
function missingFootage(dir: string, script: string): string[] {
  const before = process.env.STUDIO_SCRIPT;
  process.env.STUDIO_SCRIPT = script;
  try {
    return loadScript(dir)
      .ast.videos.map((v) => path.join(dir, v.src))
      .filter((f) => !f.endsWith(".md") && !fs.existsSync(f))
      .map((f) => path.relative(ROOT, f));
  } finally {
    if (before === undefined) delete process.env.STUDIO_SCRIPT;
    else process.env.STUDIO_SCRIPT = before;
  }
}

run("examples and fixtures compile to their committed output", () => {
  for (const dir of projects()) {
    const name = path.basename(dir);
    for (const script of scriptsOf(dir)) {
      const title = `${path.relative(ROOT, dir)}/${script}.md`;
      const missing = missingFootage(dir, script);
      if (missing.length) {
        it.skip(`${title}: footage not here (${missing.join(", ")}): just motion data-pull ${name}`, () => undefined);
        continue;
      }
      it(title, { timeout: 600_000 }, () => {
        const lock = path.join(dir, "lock", `${script}.composition.json`);
        const was = fs.existsSync(lock) ? fs.readFileSync(lock, "utf-8") : undefined;
        // no background analysis worker for each example's cut: the lock names the matte either way
        const env: NodeJS.ProcessEnv = { ...process.env, STUDIO_SCRIPT: script, STUDIO_ANALYSIS: "off" };
        delete env.NODE_OPTIONS; // the deck capture's browser dies under a preload
        const r = spawnSync("npx", ["tsx", "src/cli.ts", "compile", name], { cwd: ROOT, env, encoding: "utf-8" });
        expect(r.status, `compile failed:\n${(r.stdout + r.stderr).slice(-2000)}`).toBe(0);
        const now = fs.readFileSync(lock, "utf-8");
        if (was !== undefined && now !== was && mode !== "update") {
          fs.writeFileSync(lock, was); // leave the tree as it was; --update keeps the new one
          const a = was.split("\n");
          const b = now.split("\n");
          const at = a.findIndex((line, i) => line !== b[i]);
          expect.fail(
            `${path.relative(ROOT, lock)} changed (first at line ${at + 1}):\n- ${a[at]}\n+ ${b[at]}\n` +
              `If you meant it: just test-examples --update, then review git diff`,
          );
        }
      });
    }
  }
});
