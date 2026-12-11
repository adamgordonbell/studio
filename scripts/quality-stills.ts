// quality-stills.ts <projectDir> <timeline.json> <scale> <frame>…  — PNG stills of an already compiled project at
// the output's size (scale 2 = 4K), into <projectDir>/out/screenshots/frame-<n>.png. For scripts/quality-bench.py:
// `motion still` is always 1080.
import path from "node:path";
import { mkdirSync } from "node:fs";
import { renderStillsBatch } from "../src/remotion-server";

const [projectDir, timelinePath, scale, ...frames] = process.argv.slice(2);
const dir = path.join(projectDir, "out/screenshots");
mkdirSync(dir, { recursive: true });
await renderStillsBatch({
  projectDir,
  timelinePath,
  scale: Number(scale),
  frames: frames.map((f) => ({ frame: Number(f), output: path.join(dir, `frame-${f}.png`) })),
});
process.exit(0);
