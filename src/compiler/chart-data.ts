// Animated charts (docs/charts.md): a `chart` whose data is a CSV next to the script gets its table here, at compile,
// so the timeline (and the lock) holds the numbers drawn and a changed CSV changes the composition. The path is the
// project's media rule (src/project.ts resolveMedia): as written from the project root, else under media/.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveMedia } from "../project";
import type { Phrase } from "../types/timeline";
import { checkChartHighlight, parseChartCsv } from "../verbs-chart";

/** Fill in `table` on every chart action that names a CSV. Mutates; throws on a missing or malformed file. */
export function stampChartData(phrases: Phrase[], projectDir: string): void {
  for (const phrase of phrases) {
    for (const action of phrase.actions) {
      if (action.verb !== "chart" || !action.csv || action.table) continue;
      const rel = resolveMedia(projectDir, action.csv);
      const file = path.resolve(projectDir, rel);
      if (!existsSync(file)) throw new Error(`chart: ${action.csv} not found (looked for ${file})`);
      action.table = parseChartCsv(readFileSync(file, "utf-8"), action.time ?? "m:ss", action.csv);
      if (action.kind === "bar" && action.table.series.length > 1)
        throw new Error(`chart bar takes one value per row; ${action.csv} has ${action.table.series.length} series`);
      checkChartHighlight(action);
    }
  }
}
