// `studio deck` (and `studio preview` alongside Remotion): the project's deck in Slidev's dev server, plus a link per
// deck cue straight to the state it shows (Slidev opens a slide at a click with /<slide>?clicks=<n>). Click through the
// visuals before the video exists, or check one cue without rendering.
//
//   npx tsx src/deck/serve.ts <project> [--port 3030]
//
// The cue list comes from the last compile (timeline.json); without one, it lists the deck's named slides and steps.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveExample } from "../commands/common";
import { getOutDir } from "../paths";
import { loadScript } from "../project";
import type { Timeline } from "../types/timeline";
import { deckCues, deckIndex, isDeckSrc, stateLabel } from "./materialize";
import { linkRuntime } from "./runtime";

const args = process.argv.slice(2);
const projectDir = resolveExample(args[0] ?? ".");
const port = args.includes("--port") ? Number(args[args.indexOf("--port") + 1]) : 3030;
const url = `http://localhost:${port}`;

const ast = loadScript(projectDir).ast;
const decks = ast.videos.filter((v) => isDeckSrc(v.src));
if (decks.length === 0) {
  console.error(`✗ ${projectDir}: no deck (a deck/ folder, or a VIDEO <name> <slides.md>)`);
  process.exit(1);
}
const deck = decks[0]; // one server; a second deck gets its own `--port`
const name = deck.name ?? "default";
const entry = path.resolve(projectDir, deck.src);
linkRuntime(path.dirname(entry));
const index = deckIndex(entry);

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, "0")}`;
const link = (slide: number, click: number) => `${url}/${slide}${click ? `?clicks=${click}` : ""}`;

const timelinePath = path.join(getOutDir(projectDir), "timeline.json");
console.log(`\n  Deck ${name}: ${path.relative(projectDir, entry)} → ${url}\n`);
if (existsSync(timelinePath)) {
  const timeline = JSON.parse(readFileSync(timelinePath, "utf-8")) as Timeline;
  const names = decks.map((v) => v.name ?? "default");
  for (const { atMs, slide, click } of deckCues(timeline.actions, name, names, index)) {
    const label = stateLabel(index, slide, click);
    console.log(`  ${clock(atMs).padStart(7)}  ${label.padEnd(24)} ${link(slide, click)}`);
  }
  console.log(`\n  (cue times from the last compile: ${path.relative(projectDir, timelinePath) || timelinePath})\n`);
} else {
  for (const [n, slide] of Object.entries(index.names)) {
    const steps = index.steps[slide - 1] ?? [];
    console.log(`  ${n.padEnd(16)} ${link(slide, 0)}${steps.length ? `   steps: ${steps.join(" ")}` : ""}`);
  }
  console.log("\n  (compile the script for a link per cue)\n");
}

const bin = path.join(path.dirname(entry), "node_modules", ".bin", "slidev");
const child = spawn(bin, [path.basename(entry), "--port", String(port), "--open", "false"], {
  cwd: path.dirname(entry),
  stdio: ["ignore", "ignore", "inherit"],
});
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("exit", (code) => process.exit(code ?? 0));
