// studio lint: every check that needs no render, on the last compile. The composition warnings compile prints
// (src/planner/lint.ts), then, for a script with a deck, the deck checks (scripts/deck-layout.py: content in the
// caption lane, content under a hole). A finished render is reviewed with frame-use instead.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeckSrc } from "../deck/materialize";
import { getDeckCacheDir, getOutDir } from "../paths";
import { loadScript } from "../project";
import path from "node:path";
import { resolveExample, UsageError } from "../commands/common";
import { faceBoundsFilename } from "../pipeline";
import { lintComposition } from "../planner/lint";
import type { Composition } from "../types/composition";
import type { FaceBoundsFile, FaceBoundsSample, Timeline } from "../types/timeline";
import { cmdDeckLayout } from "./deck-layout";

/** motion lint <example> [--sheet f] [--json]: the deck options pass through to the deck checks. */
export function cmdLint(args: string[]): void {
  const target = args[0];
  if (!target || target.startsWith("--")) throw new UsageError();
  const outDir = getOutDir(resolveExample(target));
  const compPath = path.join(outDir, "composition.json");
  const timelinePath = path.join(outDir, "timeline.json");
  if (!existsSync(compPath) || !existsSync(timelinePath)) {
    console.error(`✗ No compile to read. Run \`studio compile ${target}\` first.`);
    process.exit(1);
  }
  const composition = JSON.parse(readFileSync(compPath, "utf-8")) as Composition;
  const timeline = JSON.parse(readFileSync(timelinePath, "utf-8")) as Timeline;
  const faces: Record<string, FaceBoundsSample[]> = {};
  for (const name of Object.keys(timeline.videos ?? {})) {
    const f = path.join(outDir, faceBoundsFilename(name));
    if (existsSync(f)) faces[name] = (JSON.parse(readFileSync(f, "utf-8")) as FaceBoundsFile).samples;
  }
  const json = args.includes("--json");
  const warnings = lintComposition(composition, timeline.actions, faces);
  if (json) console.log(JSON.stringify({ composition: warnings }));
  else if (warnings.length) {
    console.log(`composition: ${warnings.length} warning(s)`);
    for (const w of warnings) console.log(`  [${w.rule}] ${w.message}`);
  } else console.log("composition: no warnings");

  const hasDeck = readdirSync(outDir).some(
    (d) => d.startsWith("deck-") && existsSync(path.join(outDir, d, `${d.slice("deck-".length)}.mp4`)),
  );
  if (!hasDeck) return;
  measureText(target, outDir, composition);
  if (!json) console.log("\ndeck:");
  cmdDeckLayout(args);
}

/**
 * Each deck's type sizes per state (deck-<name>/<name>.text.json, src/deck/text-cli.ts), for the deck checks'
 * small-type finding. Measured again when the deck capture is newer than the last measurement.
 */
function measureText(target: string, outDir: string, composition: Composition): void {
  const projectDir = resolveExample(target);
  const { ast } = loadScript(projectDir);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "../deck/text-cli.ts");
  for (const v of ast.videos.filter((x) => isDeckSrc(x.src))) {
    const name = v.name ?? "default";
    const dir = path.join(outDir, `deck-${name}`);
    const video = path.join(dir, `${name}.mp4`);
    const clicks = path.join(dir, "clicks.json");
    const out = path.join(dir, `${name}.text.json`);
    if (!existsSync(video) || !existsSync(clicks)) continue;
    if (existsSync(out) && statSync(out).mtimeMs >= statSync(video).mtimeMs) continue;
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const args = ["tsx", cli, path.resolve(projectDir, v.src), clicks, out];
    args.push("--size", `${composition.width}x${composition.height}`, "--cache-dir", getDeckCacheDir(projectDir));
    if (v.query) args.push("--query", v.query);
    try {
      execFileSync("npx", args, { stdio: ["ignore", "ignore", "inherit"], env });
    } catch {
      console.warn(`⚠ deck ${name}: type sizes not measured (src/deck/text-cli.ts failed); the other checks run`);
    }
  }
}
