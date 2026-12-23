/** When a test file is over the time budget (scripts/test-budget.ts), from recorded runs alone. */
import { describe, expect, it } from "vitest";
import { BUDGET, budgetMs, over, overBudget } from "../scripts/test-budget.js";
import { SLOW } from "../scripts/slow-tests.js";
import type { Run } from "../scripts/test-times-record.js";

const FILE = "test/some.test.ts";
const { file: FILE_MS, test: TEST_MS } = BUDGET.default;
const run = (ms: number, load: [number, number] | null, tests: Record<string, number> = {}): Run & { here?: boolean } =>
  ({ at: "2026-01-01T00:00:00.000Z", head: "x", load, wallMs: ms, whole: true, tests: 1, failed: 0, files: { [FILE]: { ms, n: 1, tests } } });
const QUIET: [number, number] = [3, 5], BUSY: [number, number] = [5, 90];
const here = (r: Run) => ({ ...r, here: true });
const ms = (runs: Run[]) => budgetMs(runs, (r) => r.files[FILE]?.ms);

describe("the time a file is held to", () => {
  it.each<[string, Run[], number | undefined]>([
    ["the median of the last three quiet runs", [run(9000, QUIET), run(100, QUIET), run(300, QUIET), run(200, QUIET), run(250, QUIET)], 250],
    ["not a loaded run", [run(200, QUIET), run(60_000, BUSY)], 200],
    ["nor one whose load nobody wrote down", [run(200, QUIET), run(60_000, null)], 200],
    ["the shortest of this worktree's last three when that is less, loaded or not", [run(9000, QUIET), run(9000, QUIET), run(400, BUSY), run(700, BUSY)].map(here), 400],
    ["not a short run before those", [run(400, BUSY), run(9000, QUIET), run(9000, QUIET), run(9000, QUIET)].map(here), 9000],
    ["nor another worktree's", [run(9000, QUIET), run(400, BUSY)], 9000],
    ["nothing, with no quiet run", [run(60_000, BUSY)], undefined],
  ])("is %s", (_, runs, want) => expect(ms(runs)).toBe(want));
});

describe("over the budget", () => {
  it("by the whole file, or by one test, which is named", () => {
    expect(over([run(FILE_MS + 1, QUIET)], FILE)).toMatch(/a file$/);
    expect(over([run(FILE_MS, QUIET, { "a > slow": TEST_MS + 1 })], FILE)).toMatch(/^"a > slow" .* a test$/);
    expect(over([run(FILE_MS, QUIET, { "a > fine": TEST_MS })], FILE)).toBeNull();
    expect(over([run(60_000, BUSY)], FILE)).toBeNull();
  });
  it("by the wider limits of the exactness tier, for a file of it", () => {
    expect(over([run(FILE_MS + 1, QUIET)], FILE, BUDGET.exact)).toBeNull();
    expect(over([run(BUDGET.exact.file + 1, QUIET)], FILE, BUDGET.exact)).toMatch(/a file$/);
  });
  it("unless the list says why", () => {
    const excused = Object.keys(SLOW)[0];
    const r = run(60_000, QUIET);
    r.files[excused] = r.files[FILE];
    expect(overBudget([r], [FILE, excused]).map((b) => b.file)).toEqual([FILE]);
  });
});
