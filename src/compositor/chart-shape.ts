// Animated charts (docs/charts.md): every run of text a chart draws, shaped by the renderer itself
// (`studio-render --shape`, renderer/src/type.rs) and stamped on the entry as `props.shapes`, keyed by font,
// features and text. A bar's count-up shapes every string it will show (in tabular figures), so a frame only looks
// its glyphs up. Runs before the draw list is written, like ./type-shape.ts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Composition } from "../types/composition";
import { chartRuns } from "./chart";
import type { ShapedLine } from "./type-layout";

/** Stamp `props.shapes` on every chart entry (in place). One renderer run for all of them. */
export function shapeChartBlocks(composition: Composition, bin: string, fontsDir: string): void {
  const entries = composition.layers.flatMap((l) => l.entries).filter((e) => e.component === "chart");
  if (!entries.length) return;
  const perEntry = entries.map((e) => chartRuns(e));
  const unique = new Map(perEntry.flat().map((r) => [r.key, r]));
  const request = [...unique.values()];
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-chart-"));
  try {
    const file = path.join(dir, "shape.json");
    writeFileSync(
      file,
      JSON.stringify(
        request.map((r) => ({
          font: r.font,
          text: r.text,
          trackingEm: r.trackingEm,
          wordSpaceEm: r.wordSpaceEm,
          features: r.features ?? [],
        })),
      ),
    );
    const out = execFileSync(bin, ["--shape", file, "--fonts", fontsDir], {
      encoding: "utf-8",
      maxBuffer: 256 * 1024 * 1024,
    });
    const shaped = JSON.parse(out) as ShapedLine[];
    const byKey = new Map(request.map((r, i) => [r.key, shaped[i]]));
    entries.forEach((e, i) => {
      (e.props as Record<string, unknown>).shapes = Object.fromEntries(
        perEntry[i].map((r) => [r.key, byKey.get(r.key)]),
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
