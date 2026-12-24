/** `descript swap` (cli/swap.ts): its History row, and the labels its plan is worked out from. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const labels = vi.hoisted(() => ({ ensure: vi.fn(), stale: vi.fn() }));
vi.mock("../cli/ensure-labels.js", () => ({ ensureLabels: labels.ensure }));
vi.mock("../lib/labels.js", async (orig) => ({ ...(await orig<typeof import("../lib/labels.js")>()), labelNotes: labels.stale }));

import { labelsBeforePlan, swapRow } from "../cli/swap.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { tierEdit } from "./ui-edit-slice.js";

let said: string[];
beforeEach(() => {
  said = [];
  vi.spyOn(console, "log").mockImplementation((x) => void said.push(x));
  labels.ensure.mockReset().mockResolvedValue({ written: [1, 2], retiled: ["Don"], segmented: [], skipped: [] });
  labels.stale.mockReset().mockReturnValue(['"Don": no labels']);
});
afterEach(() => void vi.restoreAllMocks());

it("the row says what was swapped, and an undo refuses it: by its cut alone both takes would play", () => {
  const row = swapRow("draft1", { first: 12 }, { oldWords: ["so", "um"], newWords: ["so"] });
  expect(row).toMatchObject({ op: "swap", comp: "draft1", uninvertible: 'a swap of draft line 12 ("so um" → "so"): pin the old take (descript pin) and swap again' });
  const project = tierEdit();
  const r = undoRows(project, [row], { live: new Set([row.id]), log: [row] });
  expect(r.done).toEqual([]);
  expect(r.refused[0].why).toContain("swap again");
  expect(r.project).toBe(project);
});

const project = {} as never;
const fetcher = async () => "";
it("--apply makes the labels before the plan, and stops when it cannot", async () => {
  await labelsBeforePlan(project, { apply: true, noLabel: false, projectId: "p", fetcher })!();
  expect(labels.ensure).toHaveBeenCalledWith(project, { fetcher, projectId: "p" });
  expect(said).toEqual(["   [label] 2 track labeling file(s) current (1 re-tiled)"]);
  labels.ensure.mockRejectedValue(new Error("no python"));
  await expect(labelsBeforePlan(project, { apply: true, noLabel: false, projectId: "p", fetcher })!()).rejects.toThrow(/no python\n {3}\(--no-label/);
});
it("a dry run makes none, and says when the plan lacks them; --no-label asks for neither", async () => {
  await labelsBeforePlan(project, { apply: false, noLabel: false, projectId: "p", fetcher })!();
  expect(labels.ensure).not.toHaveBeenCalled();
  expect(said[0]).toContain('"Don": no labels. --apply makes them first');
  expect(labelsBeforePlan(project, { apply: true, noLabel: true, projectId: "p", fetcher })).toBeUndefined();
});
