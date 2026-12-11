// `motion preview`: Remotion Studio on the example, recompiling when script.md or the project's deck changes.

import { execSync, spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import path from "node:path";
import { getOutDir, publicDirFor } from "../paths";
import { readRenderLock } from "../render/lock";
import { resolveExample, ROOT } from "./common";
import { ensurePipeline, propsFor } from "./pipeline";
import { scriptFor } from "../project";

export function cmdPreview(example: string, port = 3000): void {
  // With a composition from an earlier compile, the preview comes up on it right away and the compile (which may
  // re-render deck slides) runs behind it: refresh when it reports. A first run has nothing to show until it compiles.
  const projectDir = resolveExample(example);
  const timelinePath = path.join(getOutDir(projectDir), "composition.json");
  const stale = existsSync(timelinePath);
  if (!stale) ensurePipeline(example);
  // the preview reads proxies where they are; each recompile rewrites this file (propsFor)
  const propsPath = propsFor(projectDir, "proxy");
  // Kill any existing Remotion Studio on the target port
  try {
    const pids = execSync(`lsof -ti :${port} 2>/dev/null`, { encoding: "utf-8" }).trim();
    if (pids) {
      console.log(`Killing existing process(es) on port ${port}: ${pids.replace(/\n/g, ", ")}`);
      execSync(`kill ${pids.replace(/\n/g, " ")}`);
    }
  } catch {
    // No process on port — fine
  }

  // Watch script.md for changes and auto-recompile (debounced). While a render holds the example's
  // lock the recompile waits: compile rewrites composition.json and the deck videos, which the
  // render reads by path as it goes.
  const scriptPath = scriptFor(projectDir);
  const outDir = getOutDir(projectDir);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let waitingOn: number | undefined;
  const recompile = () => {
    debounceTimer = null;
    const holder = readRenderLock(outDir);
    if (holder) {
      if (waitingOn !== holder.pid) {
        console.log(
          `\n→ script.md changed; pid ${holder.pid} (${holder.command}) is rendering — recompiling when it finishes`,
        );
        waitingOn = holder.pid;
      }
      debounceTimer = setTimeout(recompile, 1000);
      return;
    }
    waitingOn = undefined;
    console.log("\n→ script or deck changed, recompiling…");
    try {
      ensurePipeline(example);
      propsFor(projectDir, "proxy");
      console.log("→ recompiled — refresh browser");
    } catch (err: unknown) {
      console.error("→ compile error:", (err as Error).message);
    }
  };
  // Watch the script's folder for its name, not the file: an editor that saves by writing a new file and renaming
  // it over the old one leaves a watcher on the file itself holding the old one, deaf to every later save.
  const watcher = watch(path.dirname(scriptPath), { persistent: false }, (_event, file) => {
    if (file !== path.basename(scriptPath)) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(recompile, 300);
  });

  // The deck too: a slide or component edit re-renders the slides it touches (cached per slide) and the preview
  // picks the new deck video up on refresh.
  const deckDir = path.join(projectDir, "deck");
  const deckWatcher = existsSync(deckDir)
    ? watch(deckDir, { persistent: false, recursive: true }, (_event, file) => {
        if (!file || /(^|\/)(node_modules|dist|\.)/.test(file) || !/\.(md|vue|css|ts)$/.test(file)) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(recompile, 300);
      })
    : undefined;

  // Launch Remotion Studio (blocks until Ctrl-C)
  const studio = spawn(
    "npx",
    [
      "remotion",
      "studio",
      "src/renderer/index.ts",
      `--props=${propsPath}`,
      `--public-dir=${publicDirFor(projectDir)}`,
      `--port=${port}`,
    ],
    { stdio: "inherit", cwd: ROOT },
  );
  if (stale) {
    console.log("\n→ showing the last compile; compiling now…");
    debounceTimer = setTimeout(recompile, 3000);
  }
  studio.on("close", () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    watcher.close();
    deckWatcher?.close();
  });
}
