// studio lint: every check that needs no render, on the last compile. The warnings compile prints (a bold phrase
// with no cue: src/compiler/unused-anchors.ts; the composition's: src/planner/lint.ts), then, for a script with a deck, the deck checks (src/tools/helpers/deck-layout.py: content in the
// caption lane, content under a hole). A finished render is reviewed with frame-use instead.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deckIndex, isDeckSrc } from "../deck/materialize";
import { collapsedDeckCues, deckStepsPastClicks } from "../deck/cue-lint";
import { getDeckCacheDir, getOutDir } from "../paths";
import { loadScript } from "../project";
import path from "node:path";
import { resolveExample, UsageError } from "../commands/common";
import { loadFaceSamples } from "../pipeline";
import { lintComposition } from "../planner/lint";
import { unusedBoldAnchors } from "../compiler/unused-anchors";
import { faceCoverSamples } from "../compositor/face-cover";
import { drawListContext, shapeText } from "../render/draw-context";
import { nativeBinaryPath } from "../render/native";
import type { Composition, OverlayEntry } from "../types/composition";
import type { FaceBoundsSample, Timeline } from "../types/timeline";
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
  // the face bounds are in recording time and the composition in output time: a cut video's go through its cut
  const projectDir = resolveExample(target);
  const script = loadScript(projectDir);
  const faces = loadFaceSamples(script.ast.videos, projectDir, outDir);
  const json = args.includes("--json");
  const warnings = lintComposition(
    composition,
    timeline.actions,
    faces,
    faceCover(composition, timeline, faces, script, projectDir),
  );
  // the script's own checks compile also prints: a bold phrase no cue uses
  warnings.unshift(...unusedBoldAnchors(script.ast, timeline.tokens));
  const decks = script.ast.videos.filter((v) => isDeckSrc(v.src));
  const deckIndexOf = (name: string) => {
    const vd = decks.find((v) => (v.name ?? "default") === name);
    return vd ? deckIndex(path.resolve(projectDir, vd.src)) : undefined;
  };
  const deckNames = decks.map((v) => v.name ?? "default");
  warnings.push(
    ...deckStepsPastClicks(timeline.actions, deckNames, deckIndexOf),
    ...collapsedDeckCues(timeline.actions, deckNames, deckIndexOf, { tokens: timeline.tokens }),
  );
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
 * What lies over the face, for the face-covered rule: the frames a graphic is on, evaluated as the native render
 * draws them (src/render/native.ts readies the composition the same way). Undefined, with a note, when that fails.
 */
function faceCover(
  composition: Composition,
  timeline: Timeline,
  faces: Record<string, FaceBoundsSample[]>,
  script: { path: string; content: string },
  projectDir: string,
): Parameters<typeof lintComposition>[3] {
  const byPath: Record<string, FaceBoundsSample[]> = {};
  for (const [name, samples] of Object.entries(faces)) {
    const src = timeline.videos[name];
    if (src) byPath[src] = samples;
  }
  if (!Object.keys(byPath).length) return undefined;
  let samples;
  try {
    // the frames as the native render draws them: type shaped by its binary (without it, type is not checked)
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const bin = nativeBinaryPath(root);
    if (existsSync(bin)) shapeText(composition, bin, path.join(root, "src", "renderer", "fonts"));
    else console.warn(`⚠ face-covered: no renderer binary (${bin}), so type is not checked`);
    samples = faceCoverSamples(composition, drawListContext(composition, projectDir), byPath);
  } catch (err) {
    console.warn(`⚠ face-covered check skipped: ${(err as Error).message.split("\n")[0]}`);
    return undefined;
  }
  const lines = script.content.split("\n");
  const name = path.basename(script.path);
  /** the script line of a graphic's cue: the cue line naming its file, id or title */
  const cueLine = (e: OverlayEntry): string | undefined => {
    const p = e.props;
    const needles = [p.src, p.title, p.id]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map((v, i) => (i === 0 ? v.replace(/^media\//, "") : v));
    for (const needle of needles) {
      const i = lines.findIndex((l) => /^\s*>/.test(l) && l.includes(needle));
      if (i >= 0) return `${name}:${i + 1}`;
    }
    return undefined;
  };
  return { samples, cueLine };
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
