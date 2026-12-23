/** `descript comp-push` / `comp-pull` (cli/comp-roundtrip.ts): the verdict, the pull's file names, and what is refused before anything can be saved. */
import { asRef } from "../lib/clock-types.js";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({ gate: vi.fn(), load: vi.fn() }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: h.gate }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: async () => ({ jwt: "", projectId: "p" }) }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return { load: h.load, discard: () => {} }; } }));

import { pullPaths, pushVerdict } from "../cli/comp-roundtrip.js";

type Args = Parameters<typeof pushVerdict>;
const good: Args[1]["verify"] = { streamEqual: true, firstDiff: 0, ctxGot: "", ctxWant: "", preservedOk: true, preservedBad: [], headingsOk: true, headingsBad: [], doubled: [] };
const refusal = { ln: 1, sp: "Don", words: ["x"], why: "not on tape" } as unknown as Args[0]["refusals"][number];
const verdict = (verify: Partial<typeof good>, o: { order?: Partial<Args[2]>; refusals?: Args[0]["refusals"]; allow?: boolean; moves?: number; touched?: string[] } = {}) =>
  pushVerdict({ refusals: o.refusals ?? [] }, { verify: { ...good, ...verify }, markerMoves: 0, moves: o.moves ?? 0, touched: new Set(o.touched) }, { backward: [], twins: [], ...o.order }, o.allow ?? false);

it.each<[string, ReturnType<typeof verdict>, string[], RegExp]>([
  ["all well", verdict({}), [], /round trip: {3}✓/],
  ["reads back wrong", verdict({ streamEqual: false, firstDiff: 7, ctxGot: "a", ctxWant: "b" }), ["round trip failed"], /✗ diverges at word 7\n {5}got: {2}a\n {5}want: b/],
  ["a clip outside the edit changed", verdict({ preservedOk: false, preservedBad: ["t1"] }), ["preservation failed"], /✗ 1 clip\(s\) changed outside the edit: t1/],
  ["audio twice", verdict({ doubled: [{ ref: "r", s: asRef(1), e: asRef(2) }] }), ["audio played twice (see above)"], /✗ 1 stretch/],
  ["a heading out of place", verdict({ headingsOk: false, headingsBad: ["Intro"] }), ["headings misplaced"], /✗ Intro/],
  ["a backward step", verdict({}, { order: { backward: [{ words: "a b", at: 1 }] } }), ["words out of source order (see above)"], /✗ 1 backward/],
  ["a twin is only a warning", verdict({}, { order: { twins: [{ words: "a b", at: 1 }] } }), [], /⚠ twin copies: 1/],
  ["text not on tape", verdict({}, { refusals: [refusal] }), ["refusals present (--allow-refused to save the rest)"], /✓/],
  ["the same, allowed", verdict({}, { refusals: [refusal], allow: true }), [], /✓/],
])("pushVerdict: %s", (_, v, refusals, says) => {
  expect(v.refusals).toEqual(refusals);
  expect(v.lines.join("\n")).toMatch(says);
});

it("a push that touches and moves nothing is unchanged", () => {
  expect(verdict({}).unchanged).toBe(true);
  expect(verdict({}, { moves: 1 }).unchanged).toBe(false);
  expect(verdict({}, { touched: ["t"] }).unchanged).toBe(false);
});

it.each([
  ["newdir/", false, "newdir/base.md"], ["newdir", false, "newdir/base.md"], ["old.d", true, "old.d/base.md"], ["a/cut.md", false, "a/cut.md"],
])("comp-pull --out %s (a folder now: %s) writes %s", (out, isDir, file) => {
  const stem = file.replace(/\.md$/, "");
  expect(pullPaths(out, isDir)).toEqual({ out: file, mapPath: `${stem}.map.json`, timedPath: `${stem}.timed.md` });
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});
it.each([
  ["--comp is not the map's", ["--comp", "Two"], '--comp "Two" but the map was pulled from "One"'],
  ["the map's composition is gone", [], 'names composition "Tw", which the project does not have'],
])("comp-push --apply, %s: refused before the gate, which can save a reset", async (_, args, says) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comp-push-"));
  fs.writeFileSync(path.join(dir, "e.md"), "> a: b\n");
  fs.writeFileSync(path.join(dir, "e.map.json"), JSON.stringify({ comp: args.length ? "One" : "Tw" }));
  const comp = (name: string) => ({ composition: { id: name, name }, taus: [] });
  h.load.mockReset().mockResolvedValue({ project: { compositions: [comp("One"), comp("Two")] }, projectInfo: { name: "x" } });
  h.gate.mockReset();
  vi.resetModules();
  const printed: string[] = [];
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  const exits: unknown[] = [];
  vi.spyOn(process, "exit").mockImplementation(((c: unknown) => void exits.push(c)) as never);
  process.argv = ["node", fileURLToPath(new URL("../cli/comp-roundtrip.ts", import.meta.url)), "push", "p", path.join(dir, "e.md"), "--apply", ...args];
  await import("../cli/comp-roundtrip.js");
  await vi.waitFor(() => expect(exits).toEqual([2]), { timeout: 20_000 });
  expect(printed.join("\n")).toContain(says);
  expect(h.gate).not.toHaveBeenCalled();
}, 60_000);
