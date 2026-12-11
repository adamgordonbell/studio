/**
 * Compile-check: parse + resolve + flatten + plan all examples with transcripts.
 * Exits non-zero on any failure. Fast enough for pre-commit (~0.5s).
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { parse } from "./compiler/parse";
import { resolve } from "./compiler/resolve";
import type { TranscriptCaption } from "./compiler/resolve";
import { flatten } from "./compiler/flatten";
import { planComposition } from "./planner/plan-composition";
import { lintComposition } from "./planner/lint";
import type { FaceBoundsSample } from "./types/timeline";
import { faceBoundsFilename } from "./pipeline";
import { getOutDir } from "./paths";
import { themePresets } from "./theme-dirs";
import { isNewLayout, resolveScriptPaths, scriptsOf } from "./project";
import path from "node:path";

// Every example and fixture script whose out dir (in ~/.studio-cache, via getOutDir) has a transcript: an old-layout folder's
// script.md one or two levels down (examples/<name>/, examples/<project>/<name>/), or each top-level <name>.md of a
// new-layout project (examples/<name>/studio.yaml).
const examples: { label: string; file: string; dir: string; script?: string; out: string }[] = [];
const candidates: { dir: string; script?: string }[] = [];
const projects = ["examples", "fixtures"].flatMap((root) =>
  existsSync(root) ? readdirSync(root).map((project) => ({ root, project })) : [],
);
for (const { root, project } of projects) {
  if (project.startsWith("_")) continue;
  const projectDir = `${root}/${project}`;
  if (isNewLayout(projectDir)) {
    for (const script of scriptsOf(projectDir)) candidates.push({ dir: projectDir, script });
    continue;
  }
  if (existsSync(`${projectDir}/script.md`)) candidates.push({ dir: projectDir });
  let subs: string[];
  try {
    subs = readdirSync(projectDir);
  } catch {
    continue;
  }
  for (const sub of subs) {
    if (existsSync(`${projectDir}/${sub}/script.md`)) candidates.push({ dir: `${projectDir}/${sub}` });
  }
}
for (const { dir, script } of candidates) {
  if (script) process.env.STUDIO_SCRIPT = script;
  else delete process.env.STUDIO_SCRIPT;
  const out = getOutDir(path.resolve(dir));
  const file = script ? `${dir}/${script}.md` : `${dir}/script.md`;
  if (existsSync(`${out}/transcript.json`))
    examples.push({ label: script ? `${dir}:${script}` : dir, file, dir, script, out });
}

let failed = 0;
for (const { label: ex, file, dir, script: name, out } of examples) {
  try {
    if (name) process.env.STUDIO_SCRIPT = name;
    const transcript = JSON.parse(readFileSync(`${out}/transcript.json`, "utf-8")) as TranscriptCaption[];
    const ast = resolveScriptPaths(parse(readFileSync(file, "utf-8")), path.resolve(dir));
    const compilerTimeline = resolve(ast, transcript);
    const timeline = flatten(
      compilerTimeline.phrases,
      compilerTimeline.videos,
      compilerTimeline.durationMs,
      compilerTimeline.mask,
    );
    // Load per-video face bounds (same pattern as cli.ts)
    const faceSamplesMap: Record<string, FaceBoundsSample[]> = {};
    for (const name of Object.keys(timeline.videos)) {
      const fbName = faceBoundsFilename(name);
      const fbPath = `${out}/${fbName}`;
      if (existsSync(fbPath)) {
        const data = JSON.parse(readFileSync(fbPath, "utf-8")) as { samples?: FaceBoundsSample[] };
        if (data.samples) faceSamplesMap[name] = data.samples;
      }
    }
    const composition = planComposition({
      timeline,
      presets: themePresets(dir),
      faceSamplesMap,
      width: 1080,
      height: 1920,
    });
    const warnings = lintComposition(composition, timeline.actions);
    const warnSuffix = warnings.length > 0 ? ` ⚠ ${warnings.length} warning(s)` : "";
    console.log(`  ✓ ${ex} (${timeline.actions.length} actions, ${composition.layers.length} layers)${warnSuffix}`);
    for (const w of warnings) {
      console.log(`      [${w.rule}] ${w.message}`);
    }
  } catch (err) {
    console.error(`  ✗ ${ex}: ${(err as Error).message}`);
    failed++;
  }
}

if (failed > 0) {
  console.error(`\n${failed} example(s) failed to compile.`);
  process.exit(1);
} else {
  console.log(`\n${examples.length} examples compiled successfully.`);
}
