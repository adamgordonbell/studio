/**
 * trimSilenceToFixpoint — re-plan until a pass saves under the threshold, applying that last
 * pass too (the first version dropped it before applying, so a sub-1 s pass reported "no
 * changes" and left the silence in), and sum the stats across passes.
 */

import { describe, it, expect } from "vitest";
import { sumTrimStats, trimSilenceToFixpoint } from "../lib/audio/trim-fixpoint.js";
import type { TrimStats } from "../lib/audio/trim-silence.js";
import type { ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";

/** A stand-in project: `n` counts how many passes have been applied to it. */
type Fake = ResolvedProject & { n: number };
const fake = (n: number) => ({ n }) as unknown as Fake;
const nOf = (p: ResolvedProject) => (p as Fake).n;

function stats(saved: number, over: Partial<TrimStats> = {}): TrimStats {
  return {
    compositionName: "comp",
    totalTaus: 10,
    audioTaus: 8,
    renderedDuration: 100,
    silentRegions: saved > 0 ? 1 : 0,
    totalSilence: saved,
    edits: { shrinks: saved > 0 ? 1 : 0, splits: 0, removes: 0 },
    tausAfter: 10,
    totalTimeSaved: saved,
    testSpots: saved > 0 ? [{ time: `${saved}`, description: "spot" }] : [],
    ...over,
  };
}

const edit: Edit = { type: "replaceTau", tauId: "t", newTaus: [] };

/** Plans that return, in order, one pass per entry (seconds saved; 0 = nothing to cut). */
function planner(savings: number[]) {
  const seen: number[] = [];
  const plan = async (p: ResolvedProject) => {
    seen.push((p as Fake).n);
    const saved = savings[seen.length - 1] ?? 0;
    return { edits: saved > 0 ? [edit] : [], stats: stats(saved, { tausAfter: 10 - seen.length }) };
  };
  return { plan, seen };
}
const apply = (p: ResolvedProject) => fake((p as Fake).n + 1);

describe("trimSilenceToFixpoint", () => {
  it("applies the converged (sub-threshold) pass instead of dropping it, then stops", async () => {
    const { plan, seen } = planner([3.0, 0.5, 2.0]);
    const applied: number[] = [];
    const res = await trimSilenceToFixpoint(fake(0), {
      plan,
      apply,
      onPass: (pre, _edits, s, pass) => applied.push(nOf(pre) * 100 + pass * 10 + s.totalTimeSaved),
    });
    expect(res.passes).toBe(2);
    expect(nOf(res.project)).toBe(2); // both passes applied
    expect(seen).toEqual([0, 1]); // planned twice: on the base, then on the once-edited timeline
    expect(applied).toEqual([0 * 100 + 10 + 3.0, 1 * 100 + 20 + 0.5]); // onPass sees each pass's pre-state
    expect(res.stats.totalTimeSaved).toBe(3.5);
  });

  it("a single sub-threshold pass is still applied and reported as a change", async () => {
    const { plan } = planner([0.4]);
    const res = await trimSilenceToFixpoint(fake(0), { plan, apply });
    expect(res.passes).toBe(1);
    expect(nOf(res.project)).toBe(1);
    expect(res.stats.totalTimeSaved).toBe(0.4);
  });

  it("stops when a plan finds nothing to cut, keeping the earlier passes", async () => {
    const { plan, seen } = planner([2.0, 1.5, 0]);
    const res = await trimSilenceToFixpoint(fake(0), { plan, apply });
    expect(res.passes).toBe(2);
    expect(seen).toEqual([0, 1, 2]);
    expect(res.stats.totalTimeSaved).toBe(3.5);
  });

  it("reports the plan's own stats and no passes when nothing was ever cut", async () => {
    const { plan } = planner([0]);
    const res = await trimSilenceToFixpoint(fake(0), { plan, apply });
    expect(res.passes).toBe(0);
    expect(nOf(res.project)).toBe(0);
    expect(res.stats.totalTimeSaved).toBe(0);
  });

  it("caps at maxPasses even while every pass keeps saving", async () => {
    const { plan, seen } = planner([5, 5, 5, 5, 5, 5, 5]);
    const lines: string[] = [];
    const res = await trimSilenceToFixpoint(fake(0), { plan, apply, maxPasses: 3, log: (l) => lines.push(l) });
    expect(res.passes).toBe(3);
    expect(seen).toEqual([0, 1, 2]);
    expect(res.stats.totalTimeSaved).toBe(15);
    expect(lines.at(-1)).toMatch(/3 passes, 15\.0s saved in total/);
  });
});

describe("sumTrimStats", () => {
  it("keeps the before-fields from the first pass, after-fields from the last, and adds the counts", () => {
    const a = stats(3, {
      totalTaus: 10,
      audioTaus: 8,
      renderedDuration: 100,
      tausAfter: 12,
      edits: { shrinks: 2, splits: 1, removes: 0 },
    });
    const b = stats(0.5, {
      totalTaus: 12,
      audioTaus: 9,
      renderedDuration: 97,
      tausAfter: 13,
      edits: { shrinks: 1, splits: 0, removes: 1 },
    });
    const sum = sumTrimStats(a, b);
    expect(sum).toMatchObject({
      compositionName: "comp",
      totalTaus: 10,
      audioTaus: 8,
      renderedDuration: 100,
      tausAfter: 13,
      silentRegions: 2,
      totalSilence: 3.5,
      totalTimeSaved: 3.5,
      edits: { shrinks: 3, splits: 1, removes: 1 },
    });
    expect(sum.testSpots.map((s) => s.time)).toEqual(["3", "0.5"]);
  });
});
