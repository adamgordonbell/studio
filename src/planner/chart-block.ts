// Animated charts (docs/charts.md): what the planner adds to a `chart` entry. The face samples over the chart, for
// the compositor to stand it beside the person (src/compositor/chart-layout.ts); and when the highlight lands: the
// spoken word `at=` names, looked for forward from the chart's start (a phrase: its first word), or `at=` seconds
// into the chart. Without `at=` the highlight comes as the draw-on settles.
import type { FaceBoundsSample, Token } from "../types/timeline";
import { timeTypeWords, typeFaces } from "./type-block";

/** The props a chart entry gets from the planner, on top of its action's. */
export function chartProps(
  rest: Record<string, unknown>,
  tokens: Token[],
  faceSamplesByPath: Record<string, FaceBoundsSample[]>,
  startMs: number,
  endMs: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (rest.place !== "full") out.faces = typeFaces(faceSamplesByPath, startMs, endMs);
  const at = rest.at as string | undefined;
  if (rest.highlight !== undefined && at !== undefined) {
    const secs = /^\d+(\.\d+)?s?$/.test(at) ? Number(at.replace(/s$/, "")) : undefined;
    if (secs !== undefined) out.highlightMs = Math.round(startMs + secs * 1000);
    else {
      const [line] = timeTypeWords([at.split(/\s+/)[0]], tokens, startMs, endMs);
      const w = line?.words[0];
      if (!w?.matched)
        throw new Error(`chart at="${at}": not spoken between ${(startMs / 1000).toFixed(2)}s and the chart's end`);
      out.highlightMs = w.startMs;
    }
  }
  return out;
}
