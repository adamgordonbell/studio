/**
 * direct-receipt.test.ts — what a command that saves to Descript itself says it did (cli/live-edit.ts):
 * the undo it names is there only when undoing its rows gives everything back, and where they do not
 * the receipt says so. The store is a stand-in; the project is the slice.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "direct-receipt-"));
vi.stubEnv("FST_STATE_DIR", dir);
vi.stubEnv("FST_CHAIN_DIR", dir); // no real episode's data.toml is read

import { finishLiveEdit, type LiveEdit } from "../cli/live-edit.js";
import { runsOf, unitsToUndo } from "../cli/revert.js";
import { applyCompEditPlan, audioTaus, findComp, parseCompEditSpecs, planCompEdits } from "../lib/comp-edits.js";
import { clipName } from "../lib/clip-name.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { applyPush, planPush } from "../lib/comp-roundtrip/push.js";
import { notGivenBack } from "../lib/fst/gives-back.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { readResolved } from "../lib/fst/resolved.js";
import { listMarkers, setMarkerTextEdits } from "../lib/markers.js";
import type { Receipt } from "../lib/receipt.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { sliceEdit } from "./ui-edit-slice.js";

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
let n = 0;
beforeEach(() => {
  projectId = `p${++n}`;
  for (const m of ["log", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});

/** Save `project` over `before`, and read the receipt as `--json` prints it. */
async function saved(before: ResolvedProject, project: ResolvedProject, over: Partial<LiveEdit>): Promise<Receipt> {
  const store = { gate: () => [], preexisting: () => [], discard: () => undefined, loaded: () => ({ project: before, name: "slice", headRef: "h0" }), save: () => Promise.resolve({ headRef: "h1", serverIndex: 1 }) };
  const { argv } = process;
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  process.argv = [...argv, "--json"];
  try {
    expect(await finishLiveEdit({ store, projectId, project, apply: true, ...over })).toBe(true);
  } finally {
    process.argv = argv;
    write.mockRestore();
  }
  return JSON.parse(out.find((l) => l.startsWith("{")) ?? "") as Receipt;
}

it("a list of clip edits is one run, and its receipt's undo takes back all of it", async () => {
  const p = sliceEdit();
  const [, a, b] = audioTaus(findComp(p, COMP));
  const { offset } = b.audioSegment!;
  const plan = planCompEdits(p, COMP, parseCompEditSpecs([{ op: "remove", clip: clipName(a.id) }, { op: "trim", clip: clipName(b.id), edge: "start", to: offset + 0.5 }]));
  const res = applyCompEditPlan(p, plan, { share: true });
  const r = await saved(p, res.project, { history: res.applied.map((s) => ({ what: s.step.spec.op, rows: () => manualEntriesForEdits(s.pre, s.edits, { op: `edit-comp ${s.step.spec.op}`, comp: COMP }) })) });
  expect(r).toMatchObject({ project: { id: projectId, name: "slice" }, head: { before: "h0", after: "h1" }, saved: true });
  expect(r.heard).toEqual([expect.objectContaining({ composition: COMP, clips: expect.arrayContaining([expect.objectContaining({ clip: clipName(a.id), what: "gone" }), expect.objectContaining({ clip: clipName(b.id), what: "changed" })]) as object[] })]);
  expect(r.runs).toHaveLength(1);
  expect(r.undo).toBe(`descript revert ${projectId} --run ${r.runs[0].slice(0, 8)} --apply`);

  const log = readResolved(projectId);
  expect(runsOf(log)).toHaveLength(1);
  const chosen = unitsToUndo(log, new Set(log.map((e) => e.id)), { run: r.runs[0].slice(0, 8) });
  if (!("units" in chosen)) throw new Error("no run of that id");
  expect(notGivenBack(p, res.project, chosen.units.flatMap((u) => u.rows))).toEqual([]);
}, 60_000);

it("words cut by a draft push are in History; a line moved is not, and the receipt says why", async () => {
  const p = sliceEdit();
  const { markdown, map } = pullComp(p, COMP);
  const lines = markdown.split("\n").filter((l) => l.startsWith("> "));
  const pushed = (md: string) => {
    const res = applyPush(p, map, planPush(p, map, md), { share: true });
    return saved(p, res.project, { wholeOnly: true, history: res.steps.map((s) => ({ what: "the push", rows: () => manualEntriesForEdits(s.pre, s.edits, { op: "apply", comp: COMP }) })) });
  };
  const cut = await pushed(markdown.replace(`${lines[1]}\n`, ""));
  expect(cut.heard[0].words?.some((w) => w.lost)).toBe(true);
  expect(cut.undo).toMatch(/--run/);

  projectId += "-moved";
  const moved = await pushed(markdown.replace(`${lines[0]}\n`, "").replace(lines[1], `${lines[1]}\n\n${lines[0]}`));
  expect(moved.heard).not.toEqual([]);
  expect(moved.undo).toBeUndefined();
  expect(moved.noUndo).toMatch(/not in History/);
  expect(readResolved(projectId)).toEqual([]);
}, 60_000);

it("new heading labels are undone by name; one renamed since is not overwritten; a replaced set is not in History", async () => {
  const p = applyEdits(sliceEdit(), [{ type: "setMarkers", compositionId: findComp(sliceEdit(), COMP).composition.id, markers: [{ tauId: findComp(sliceEdit(), COMP).taus[0].id, text: "Old" }] }]);
  const [m] = listMarkers(p, COMP);
  const edits = setMarkerTextEdits(p, COMP, [{ id: m.id, text: "New" }]);
  const after = applyEdits(p, edits);
  const rows = () => manualEntriesForEdits(p, edits, { op: "markers", comp: COMP });
  const r = await saved(p, after, { wholeOnly: true, history: [{ what: "the labels", rows }] });
  expect(r.undo).toMatch(/--run/);
  const later = applyEdits(after, setMarkerTextEdits(after, COMP, [{ id: m.id, text: "Later" }]));
  expect(notGivenBack(p, later, rows()).join()).toMatch(/the heading is "Later" now/);

  projectId += "-set";
  const set = await saved(p, after, { wayBack: "write the old ones again" });
  expect(set.noUndo).toMatch(/not in History.*write the old ones again/);
}, 60_000);

it("rows that hold only part of an edit are not offered as its undo", async () => {
  const p = sliceEdit();
  const [, a, b] = audioTaus(findComp(p, COMP));
  const first = applyEdits(p, [{ type: "replaceTau", tauId: a.id, newTaus: [] }]);
  const both = applyEdits(first, [{ type: "replaceTau", tauId: b.id, newTaus: [] }]);
  const r = await saved(p, both, { history: [{ what: "one of two", rows: () => manualEntriesForEdits(first, [{ type: "replaceTau", tauId: b.id, newTaus: [] }], { op: "x", comp: COMP }) }] });
  expect(r.undo).toBeUndefined();
  expect(r.noUndo).toMatch(new RegExp(`takes back only part of it \\(.*what "${COMP}" plays`));
}, 60_000);
