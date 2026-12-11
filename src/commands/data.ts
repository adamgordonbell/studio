// DVC asset commands: data-pull, data-push, data-drop, data-trim-except (docs/assets.md).

import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "./common";

/** DVC 3 only accepts .dvc files or stages as pull/push targets, not directories. */
function exampleDvcFiles(examplePath: string): string[] {
  // the pointers git tracks, not a walk of the folder: a walk follows the project's links (brand/, a deck's
  // node_modules) to pointers that belong to other folders, and DVC refuses those as git-ignored
  return execSync(`git ls-files -- "${examplePath}"`, { cwd: ROOT, encoding: "utf-8" })
    .split("\n")
    .filter((f) => f.endsWith(".dvc"))
    .sort();
}

/** The brand themes' DVC-tracked assets: deck/themes/<brand>/public/*.dvc. */
function brandDvcFiles(): string[] {
  const themes = path.join(ROOT, "deck", "themes");
  if (!existsSync(themes)) return [];
  return readdirSync(themes)
    .flatMap((t) => {
      const pub = path.join(themes, t, "public");
      return existsSync(pub)
        ? readdirSync(pub)
            .filter((f) => f.endsWith(".dvc"))
            .map((f) => path.join("deck", "themes", t, "public", f))
        : [];
    })
    .sort();
}

/** examples/<name> or, for a feature test, fixtures/<name> (relative to the repo root). */
function relDir(example: string): string {
  return existsSync(path.join(ROOT, "examples", example)) ? `examples/${example}` : `fixtures/${example}`;
}

export function cmdDataPull(example?: string): void {
  if (example) {
    const examplePath = `${relDir(example)}/`;
    // the example's own files, and the built-in themes' videos (deck/themes/<brand>/public)
    const common = brandDvcFiles();
    const targets = [...exampleDvcFiles(examplePath), ...common];
    console.log(`→ Pulling assets: ${examplePath} (${targets.length - common.length} files) + ${common.join(", ")}`);
    execSync(`dvc pull ${targets.map((t) => `"${t}"`).join(" ")}`, { stdio: "inherit", cwd: ROOT });
  } else {
    console.log("→ Pulling all assets (this may take a while — full dataset)");
    execSync("dvc pull", { stdio: "inherit", cwd: ROOT });
  }
}

export function cmdDataPush(example: string): void {
  const examplePath = `${relDir(example)}/`;
  const targets = exampleDvcFiles(examplePath);
  if (targets.length === 0) {
    console.log(`→ No .dvc files under ${examplePath}; nothing to push`);
    return;
  }
  console.log(`→ Pushing assets: ${examplePath} (${targets.length} files)`);
  execSync(`dvc push ${targets.map((t) => `"${t}"`).join(" ")}`, { stdio: "inherit", cwd: ROOT });
}

/** Drop DVC-tracked assets from a single example dir. Returns number of assets dropped. */
function dropExampleAssets(exampleDir: string, exampleLabel: string): number {
  const dvcFiles = readdirSync(exampleDir).filter((f) => f.endsWith(".dvc"));
  let dropped = 0;
  for (const dvcFile of dvcFiles) {
    const content = readFileSync(path.join(exampleDir, dvcFile), "utf-8");
    const match = /^\s*path:\s*(.+)$/m.exec(content);
    if (!match) continue;
    const trackedPath = path.join(exampleDir, match[1].trim());
    if (existsSync(trackedPath)) {
      const isDir = statSync(trackedPath).isDirectory();
      rmSync(trackedPath, { recursive: isDir, force: true });
      console.log(`  ${exampleLabel}/${match[1].trim()}`);
      dropped++;
    }
  }
  return dropped;
}

export function cmdDataDrop(example: string): void {
  const exampleDir = path.resolve(ROOT, relDir(example));
  if (!existsSync(exampleDir)) {
    console.error(`✗ Example not found: examples/${example}`);
    process.exit(1);
  }
  const dropped = dropExampleAssets(exampleDir, example);
  if (dropped === 0) {
    console.log(`No DVC-tracked assets found in examples/${example}`);
  } else {
    console.log(`\n→ Dropped ${dropped} asset(s) from examples/${example} (pointer files kept)`);
    console.log(`  Re-pull with: just motion data-pull ${example}`);
  }
}

export function cmdDataTrimExcept(keep: string): void {
  const examplesDir = path.resolve(ROOT, "examples");

  // Collect all example subdirs that have .dvc files (up to 2 levels deep)
  const candidates: string[] = [];
  for (const top of readdirSync(examplesDir)) {
    if (top.endsWith(".dvc")) continue;
    const topDir = path.join(examplesDir, top);
    if (!statSync(topDir).isDirectory()) continue;
    // Check top-level dir itself
    if (readdirSync(topDir).some((f) => f.endsWith(".dvc"))) {
      candidates.push(top);
    }
    // Check one level deeper
    for (const sub of readdirSync(topDir)) {
      const subDir = path.join(topDir, sub);
      if (!statSync(subDir).isDirectory()) continue;
      if (readdirSync(subDir).some((f) => f.endsWith(".dvc"))) {
        candidates.push(`${top}/${sub}`);
      }
    }
  }

  const toDrop = candidates.filter((c) => c !== keep);
  if (toDrop.length === 0) {
    console.log(`Nothing to drop — only examples/${keep} has assets.`);
    return;
  }

  console.log(`Keeping: examples/${keep}`);
  console.log(`Dropping ${toDrop.length} example(s):\n`);

  const cacheRoot = process.env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache");

  let totalAssets = 0;
  let totalOutDirs = 0;
  for (const example of toDrop) {
    totalAssets += dropExampleAssets(path.join(examplesDir, example), example);
    const outDir = path.join(cacheRoot, "examples", example, "out");
    if (existsSync(outDir)) {
      rmSync(outDir, { recursive: true, force: true });
      console.log(`  ${example}/out (pipeline cache)`);
      totalOutDirs++;
    }
  }

  console.log(`\n→ Dropped ${totalAssets} asset(s) + ${totalOutDirs} out dir(s) (pointer files kept)`);
  console.log(`\n→ Running dvc gc to free cache...`);
  execSync("dvc gc --workspace -f", { stdio: "inherit", cwd: ROOT });
  console.log(`\n  Re-pull any example with: just motion data-pull <example>`);
}
